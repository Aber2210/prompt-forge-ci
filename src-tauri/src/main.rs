// 发布构建时不要额外弹出控制台窗口
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod assembly;
mod http_fetch;
mod net_guard;
mod secret_vault;
mod secrets;
mod single_instance;
mod stream_fetch;

use secrets::{portable_data_dir, redact_secrets};

// 与 TS src/lib/limits.ts 的 MAX_SYNC_BODY_BYTES 保持一致（scripts/check-versions.mjs 校验）
const MAX_SYNC_BODY_BYTES: usize = 64 * 1024 * 1024;

fn main() {
    // 单实例保护：同一用户会话已有 PromptForge 在运行时直接退出，
    // 避免两个进程同时写 data/ 下的 WebView2 IndexedDB 与快照文件。
    if !single_instance::acquire_app_instance() {
        return;
    }

    let data_dir = portable_data_dir();

    // Rust 崩溃捕获：panic 写 crash.log 到 data 目录（绿色版数据跟随程序），
    // 与前端诊断日志一起供用户导出排查。不自动上报，仅本地落盘。
    std::panic::set_hook(Box::new(|info| {
        use std::io::Write as _;
        let payload = if let Some(s) = info.payload().downcast_ref::<&str>() {
            (*s).to_string()
        } else if let Some(s) = info.payload().downcast_ref::<String>() {
            s.clone()
        } else {
            "未知 panic 载荷".to_string()
        };
        let loc = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "未知位置".to_string());
        // panic 载荷里可能带出 URL（含 userinfo）或请求头值，落盘前统一脱敏
        let payload = redact_secrets(&payload);
        // 数据目录可能不可写（只读介质），失败静默，崩溃日志是尽力而为
        if let Some(d) = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|p| p.join("data")))
        {
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(d.join("crash.log"))
            {
                let _ = writeln!(f, "[{loc}] {payload}");
            }
        }
        eprintln!("panic at {loc}: {payload}");
    }));

    tauri::Builder::default()
        // 桌面端自动更新：检查 tauri.conf.json 中 plugins.updater.endpoints（GitHub Releases latest.json），
        // 验签（pubkey）后下载并安装 NSIS 更新包；前端通过 @tauri-apps/plugin-updater 调用。
        .plugin(tauri_plugin_updater::Builder::new().build())
        // 桌面端 fetch 走自建 pf_fetch 命令（reqwest）：目标校验 + 环回/私网拦截，
        // 不再注册 tauri-plugin-http（原方案全通配任意 URL，见 M-2）。
        .invoke_handler(tauri::generate_handler![
            http_fetch::pf_fetch,
            http_fetch::pf_abort,
            stream_fetch::pf_fetch_stream,
            stream_fetch::pf_download_info,
            stream_fetch::pf_read_download_chunk,
            stream_fetch::pf_remove_download,
            secret_vault::pf_vault_set,
            secret_vault::pf_vault_import_legacy,
            secret_vault::pf_vault_delete,
            secret_vault::pf_vault_status,
            secret_vault::pf_vault_clear,
            secret_vault::pf_vault_hmac_sha256,
            secret_vault::pf_vault_verify_hmac,
            net_guard::pf_set_allowed_hosts,
            assembly::pf_ffmpeg_probe,
            assembly::pf_assembly_upload,
            assembly::pf_assembly_run,
            assembly::pf_assembly_cancel
        ])
        .setup(move |app| {
            // 窗口在 setup 里手动创建，而不是写在 tauri.conf.json 的 app.windows 里：
            // 配置里的 dataDirectory 只接受相对路径，且会被拼到 %LOCALAPPDATA% 下，
            // 无法指向 exe 同级目录；只有 WebviewWindowBuilder::data_directory 能吃绝对路径。
            let mut builder = tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("index.html".into()),
            )
            .title("PromptForge")
            .inner_size(1440.0, 920.0)
            .min_inner_size(960.0, 620.0)
            .resizable(true)
            .center()
            .disable_drag_drop_handler()
            // 只允许应用自身的导航（tauri:// 协议与 tauri.localhost 本地源），
            // 阻止外链把 WebView 主窗口导向外部站点（钓鱼面）。
            .on_navigation(|url| {
                url.scheme() == "tauri"
                    || url
                        .host_str()
                        .is_some_and(|h| h.eq_ignore_ascii_case("tauri.localhost"))
            });

            if let Some(dir) = &data_dir {
                builder = builder.data_directory(dir.clone());
            }

            builder.build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("启动 PromptForge 失败");
}

#[cfg(test)]
mod tests {
    use std::net::IpAddr;

    use crate::http_fetch::{abort_request, cancel_state, register_cancel, start_fetch_frame};
    use crate::net_guard::{
        allowed_host_for, check_target, is_allowed_for_whitelisted_host, is_blocked_ip,
        is_safe_cross_origin_header, plan_host_update, redirect_method, sanitize_allowed_host,
        set_allowed_private_hosts,
    };
    #[cfg(windows)]
    use crate::secrets::dpapi;
    use crate::secrets::{hex_decode, hex_encode, redact_secrets};

    fn u(s: &str) -> reqwest::Url {
        reqwest::Url::parse(s).unwrap()
    }

    #[test]
    fn blocks_loopback_private_and_metadata() {
        for t in [
            "http://127.0.0.1:8787/",
            "http://[::1]/",
            "http://localhost/",
            "http://foo.localhost/x",
            "http://10.0.0.5/x",
            "http://172.16.0.1/",
            "http://192.168.1.1:5006/",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.100.100.200/",
            "http://[fc00::1]/",
            "http://[fe80::1]/",
        ] {
            assert!(check_target(&u(t), None).is_err(), "{t} 应被拦截");
        }
    }

    #[test]
    fn allows_public_targets() {
        for t in [
            "https://dav.jianguoyun.com/dav/",
            "https://raw.githubusercontent.com/f/prompts.chat/main/prompts.csv",
            "http://1.1.1.1/",
            "http://[2606:4700::1111]/",
        ] {
            assert!(check_target(&u(t), None).is_ok(), "{t} 不应被拦截");
        }
    }

    #[test]
    fn check_target_returns_pinned_ips() {
        // IP 字面量：返回该 IP 本身，供连接层 pin
        let ips = check_target(&u("http://8.8.8.8/"), None).unwrap();
        assert_eq!(ips.len(), 1);
        assert_eq!(ips[0], "8.8.8.8".parse::<IpAddr>().unwrap());
        // 放行主机（私网 IP）：返回解析出的私网 IP
        let priv_ips = check_target(&u("http://192.168.1.10:5006/"), Some("192.168.1.10")).unwrap();
        assert_eq!(priv_ips.len(), 1);
        assert_eq!(priv_ips[0], "192.168.1.10".parse::<IpAddr>().unwrap());
        // 被拦截的目标不返回 IP
        assert!(check_target(&u("http://127.0.0.1/"), None).is_err());
    }

    #[test]
    fn allow_private_host_relaxes_only_matching_host() {
        // 放行主机（NAS 的私网 IP）：私网地址可访问
        assert!(check_target(&u("http://192.168.1.10:5006/"), Some("192.168.1.10")).is_ok());
        // 公网 WebDAV 主机（如坚果云）也能解析到公网地址，不能因开启内网放行而全部失败
        assert!(check_target(&u("http://1.1.1.1/dav/"), Some("1.1.1.1")).is_ok());
        // 被禁止类别即使主机命中白名单也拒绝（云元数据/共享地址空间/基准测试网段）
        for ip in [
            "169.254.169.254",
            "100.100.100.200",
            "198.18.0.1",
            "0.0.0.0",
            "224.0.0.1",
        ] {
            let url = u(&format!("http://{ip}/"));
            assert!(
                check_target(&url, Some(ip)).is_err(),
                "{ip} 命中白名单也不得放行"
            );
        }
        for ip in ["1.1.1.1", "192.168.1.10", "127.0.0.1", "169.254.1.1"] {
            assert!(
                is_allowed_for_whitelisted_host(&ip.parse::<IpAddr>().unwrap()),
                "{ip} 应允许"
            );
        }
        assert!(!is_allowed_for_whitelisted_host(
            &"169.254.169.254".parse::<IpAddr>().unwrap()
        ));
        // 环回也可放行（本机 WebDAV 测试场景）；localhost 无需外部 DNS，测试环境可靠
        assert!(check_target(&u("http://localhost:8787/"), Some("localhost")).is_ok());
        // 主机不匹配：即使传了放行主机，其它私网/环回/元数据地址仍被拦截（重定向链 SSRF 收敛）
        for t in [
            "http://127.0.0.1:8787/",
            "http://192.168.1.11:5006/",
            "http://169.254.169.254/latest/meta-data/",
            "http://100.100.100.200/",
            "http://localhost/",
        ] {
            assert!(
                check_target(&u(t), Some("192.168.1.10")).is_err(),
                "{t} 应被拦截（主机不匹配）"
            );
        }
    }

    #[test]
    fn blocks_non_http_schemes_even_with_host_flag() {
        for t in [
            "file:///etc/passwd",
            "ftp://example.com/",
            "gopher://example.com/",
            "javascript:alert(1)",
        ] {
            assert!(
                check_target(&u(t), Some("example.com")).is_err(),
                "{t} 协议应被拒绝"
            );
        }
    }

    #[test]
    fn blocked_ip_classifier() {
        assert!(is_blocked_ip("::ffff:127.0.0.1".parse().unwrap()));
        assert!(is_blocked_ip("::ffff:10.0.0.1".parse().unwrap()));
        assert!(is_blocked_ip("100.64.0.1".parse().unwrap()));
        assert!(is_blocked_ip("100.100.100.200".parse().unwrap()));
        assert!(is_blocked_ip("0.0.0.0".parse().unwrap()));
        assert!(!is_blocked_ip("8.8.8.8".parse().unwrap()));
        assert!(!is_blocked_ip("2606:4700::1111".parse().unwrap()));
    }

    #[test]
    fn redirect_method_rules() {
        // 303 一律转 GET（任意方法）
        assert_eq!(redirect_method(303, "POST"), Some("GET"));
        assert_eq!(redirect_method(303, "PUT"), Some("GET"));
        assert_eq!(redirect_method(303, "PROPFIND"), Some("GET"));
        // 301/302 仅对 POST 转 GET
        assert_eq!(redirect_method(301, "POST"), Some("GET"));
        assert_eq!(redirect_method(302, "POST"), Some("GET"));
        // 301/302 的非 POST 方法保持
        assert_eq!(redirect_method(301, "GET"), None);
        assert_eq!(redirect_method(302, "PUT"), None);
        assert_eq!(redirect_method(301, "PROPFIND"), None);
        // 非重定向状态不重写
        assert_eq!(redirect_method(200, "POST"), None);
    }

    #[test]
    fn cross_origin_header_whitelist() {
        assert!(is_safe_cross_origin_header("Accept"));
        assert!(is_safe_cross_origin_header("accept-language"));
        assert!(is_safe_cross_origin_header("If-None-Match"));
        assert!(is_safe_cross_origin_header("Range"));
        assert!(!is_safe_cross_origin_header("Authorization"));
        assert!(!is_safe_cross_origin_header("Cookie"));
        assert!(!is_safe_cross_origin_header("Proxy-Authorization"));
        assert!(!is_safe_cross_origin_header("x-api-key"));
        assert!(!is_safe_cross_origin_header("x-auth-token"));
        assert!(!is_safe_cross_origin_header("Content-Type"));
    }

    #[test]
    fn allowed_host_validation_rejects_wildcards_ports_and_urls() {
        assert_eq!(
            sanitize_allowed_host("NAS.LAN."),
            Some("nas.lan".to_string())
        );
        assert_eq!(
            sanitize_allowed_host("192.168.1.10"),
            Some("192.168.1.10".to_string())
        );
        assert_eq!(sanitize_allowed_host("[::1]"), Some("[::1]".to_string()));
        for bad in [
            "",
            "   ",
            "*.lan",
            "nas.lan:5005",
            "http://nas.lan",
            "nas.lan/x",
            "u@nas.lan",
            "nas.lan evil",
            "[::1",
            "*",
        ] {
            assert!(sanitize_allowed_host(bad).is_none(), "{bad} 应被拒绝");
        }
    }

    #[test]
    fn hex_decode_rejects_non_ascii_without_panic() {
        // 多字节 UTF-8 且字节数为偶数：旧实现按字节切片会 panic
        assert!(hex_decode("密码").is_err());
        assert!(hex_decode("密码ab").is_err());
        assert!(hex_decode("１２").is_err());
    }

    #[test]
    fn hex_roundtrip() {
        // 字节串字面量 b"..." 只接受 ASCII，中文用 str.as_bytes() 进迭代
        for raw in [b"".as_slice(), "p@ss 中文密码".as_bytes(), &[0u8, 255, 128]] {
            let enc = hex_encode(raw);
            assert_eq!(hex_decode(&enc).unwrap(), raw, "hex 往返应一致");
        }
        assert!(hex_decode("zz").is_err());
        assert!(hex_decode("abc").is_err()); // 奇数长度
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_roundtrip() {
        let secret = "s3cret-网盘应用密码";
        let cipher = dpapi::protect(secret.as_bytes()).expect("加密应成功");
        assert_ne!(cipher, secret.as_bytes(), "密文不应等于明文");
        let back = dpapi::unprotect(&cipher).expect("解密应成功");
        assert_eq!(back, secret.as_bytes());
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_rejects_garbage() {
        // 随机字节不是合法 DPAPI blob，解密应失败而不是 panic
        assert!(dpapi::unprotect(&[1, 2, 3, 4]).is_err());
    }

    #[test]
    fn crash_log_redacts_credentials() {
        let s = redact_secrets(
            "fetch https://alice:s3cret@dav.example.com/dir token=abc123 password: hunter2",
        );
        assert!(!s.contains("s3cret"), "{s}");
        assert!(!s.contains("abc123"), "{s}");
        assert!(!s.contains("hunter2"), "{s}");
        assert!(s.contains("dav.example.com"), "{s}");
    }

    #[test]
    fn host_update_requires_user_approval_for_new_hosts() {
        // 请求 nas.lan + 192.168.1.10，仅 nas.lan 已获用户批准：新主机待确认、生效名单不含未批准项
        let req = vec!["nas.lan".to_string(), "192.168.1.10".to_string()];
        let approved = vec!["nas.lan".to_string()];
        let (pending, effective) = plan_host_update(&req, &approved);
        assert_eq!(pending, vec!["192.168.1.10".to_string()]);
        assert_eq!(effective, vec!["nas.lan".to_string()]);
        // 全部已批准：无需再弹确认；关闭开关传来的空名单：生效名单为空
        let (pending, effective) = plan_host_update(&approved, &approved);
        assert!(pending.is_empty());
        assert_eq!(effective, approved);
        let (pending, effective) = plan_host_update(&[], &approved);
        assert!(pending.is_empty());
        assert!(effective.is_empty());
    }

    #[test]
    fn confirm_message_lists_hosts_and_defaults_to_no() {
        let msg =
            crate::net_guard::confirm_message(&["nas.lan".to_string(), "192.168.1.10".to_string()]);
        assert!(msg.contains("nas.lan"), "{msg}");
        assert!(msg.contains("192.168.1.10"), "{msg}");
        assert!(msg.contains("「否」"), "{msg}");
        assert!(msg.contains("默认按钮"), "{msg}");
    }

    #[test]
    fn global_allowlist_is_the_only_source_of_private_permission() {
        let _lock = crate::net_guard::allowlist_test_lock();
        let u = |s: &str| reqwest::Url::parse(s).unwrap();
        // 大小写与尾点归一
        set_allowed_private_hosts(vec!["NAS.LAN.".to_string(), "   ".to_string()]);
        assert_eq!(
            allowed_host_for(&u("http://nas.lan/dav/")),
            Some("nas.lan".to_string())
        );
        // 未登记主机不因 URL 形态而放行
        assert_eq!(allowed_host_for(&u("http://192.168.1.10/dav/")), None);
        // 清空后立即失效
        set_allowed_private_hosts(vec![]);
        assert_eq!(allowed_host_for(&u("http://nas.lan/dav/")), None);
    }

    #[test]
    fn fetch_frame_prefix_encodes_meta_length_and_json() {
        let meta = br#"{"status":200,"headers":[],"url":"https://example.com/"}"#;
        let mut frame = start_fetch_frame(meta);
        assert_eq!(&frame[..4], &(meta.len() as u32).to_be_bytes());
        assert_eq!(&frame[4..], meta);
        frame.extend_from_slice(b"body-bytes");
        assert_eq!(&frame[4 + meta.len()..], b"body-bytes");
    }

    #[test]
    fn cancel_registry_aborts_active_and_cleans_up() {
        let guard = register_cancel("req_test_active");
        assert!(!guard.flag.is_canceled());
        abort_request("req_test_active");
        assert!(guard.flag.is_canceled());
        let id = guard.id.clone();
        drop(guard);
        let state = cancel_state().lock().unwrap();
        assert!(!state.active.contains_key(&id), "guard 应移除活跃项");
        assert!(!state.pre.iter().any(|x| x == &id), "预取消槽不应残留");
    }

    #[test]
    fn cancel_registry_handles_abort_before_register() {
        abort_request("req_test_pre");
        let guard = register_cancel("req_test_pre");
        assert!(guard.flag.is_canceled(), "预取消应在注册时立即生效");
        {
            let state = cancel_state().lock().unwrap();
            assert!(!state.pre.iter().any(|x| x == "req_test_pre"));
        }
    }

    #[cfg(windows)]
    #[test]
    fn single_instance_mutex_rejects_second_acquire() {
        // 名称带进程 id 防并行测试/多实例冲突
        let name = format!(
            "Local\\PromptForge.SingleInstance.Test.{}",
            std::process::id()
        );
        let first =
            crate::single_instance::acquire_named_mutex(&name).expect("首次创建命名互斥量应成功");
        assert!(
            crate::single_instance::acquire_named_mutex(&name).is_none(),
            "同名互斥量已被持有，第二次获取应失败"
        );
        crate::single_instance::release_named_mutex(first);
        // 释放后可重新获取（证明上面的 None 确实来自已存在判定）
        let again = crate::single_instance::acquire_named_mutex(&name).expect("释放后应可重新获取");
        crate::single_instance::release_named_mutex(again);
    }

    #[cfg(unix)]
    #[test]
    fn single_instance_flock_rejects_second_acquire() {
        // 文件名带进程 id，避免与并行测试/正在运行的真实实例冲突
        let path = std::env::temp_dir().join(format!(
            "promptforge-single-instance-test-{}.lock",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let first = crate::single_instance::try_lock_path(&path).expect("首次 flock 独占锁应成功");
        assert!(
            crate::single_instance::try_lock_path(&path).is_none(),
            "同一路径已被持有，第二次加锁应失败"
        );
        drop(first);
        // 释放后可重新获取（证明上面的 None 确实来自 flock 冲突，而非路径/权限错误）
        let again = crate::single_instance::try_lock_path(&path).expect("释放后应可重新获取");
        drop(again);
        let _ = std::fs::remove_file(&path);
    }
}
