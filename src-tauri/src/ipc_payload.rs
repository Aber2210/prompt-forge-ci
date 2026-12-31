//! IPC Raw/Json 载荷共享解析助手（M-027：http_fetch 与 assembly 上传复用同一份 base64 元数据头解码、
//! JSON 数字字节数组解析与 Raw/Json 分支选择）。

use std::borrow::Cow;

use base64::Engine as _;
use tauri::http::HeaderMap;
use tauri::ipc::InvokeBody;

pub(crate) fn base64_decode(s: &str, label: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD
        .decode(s)
        .map_err(|e| format!("{label}：{e}"))
}

/// 解码 base64 元数据头为指定类型 T（反序列化与尺寸上限统一处理）。
pub(crate) fn decode_meta_header<T: serde::de::DeserializeOwned>(
    value: &str,
    max_meta_bytes: usize,
    label: &str,
) -> Result<T, String> {
    if value.len() > max_meta_bytes.div_ceil(3) * 4 {
        return Err(format!("{label} 元数据过大"));
    }
    let bytes = base64_decode(value, &format!("{label} 元数据头无效"))?;
    if bytes.len() > max_meta_bytes {
        return Err(format!("{label} 元数据过大"));
    }
    serde_json::from_slice(&bytes).map_err(|e| format!("{label} 元数据不是合法 JSON：{e}"))
}

/// postMessage 回退：JSON 数字数组 → 原始字节（先做长度上限检查再分配）。
pub(crate) fn parse_json_bytes_array(
    v: &serde_json::Value,
    label: &str,
    size_check: &impl Fn(usize) -> Result<(), String>,
) -> Result<Vec<u8>, String> {
    let arr = v
        .as_array()
        .ok_or_else(|| format!("{label} 回退载荷不是字节数组"))?;
    size_check(arr.len())?;
    let mut bytes = Vec::with_capacity(arr.len());
    for item in arr {
        let b = item
            .as_u64()
            .and_then(|n| u8::try_from(n).ok())
            .ok_or_else(|| format!("{label} 回退载荷含非法字节"))?;
        bytes.push(b);
    }
    Ok(bytes)
}

/// 统一 Raw / (Json + 元数据头) 分支选择：
/// - 命中上述形态返回 `Ok(Some((meta, bytes)))`（调用方做各自非空等业务校验）；
/// - Json 且无元数据头返回 `Ok(None)`，交由调用方解析各自 legacy JSON 参数形态。
///
/// extract_meta_and_body 返回的元数据与请求字节对（类型别名避免 type_complexity）。
pub(crate) type MetaAndBody<'a, T> = (T, Cow<'a, [u8]>);

pub(crate) fn extract_meta_and_body<'a, T: serde::de::DeserializeOwned>(
    body: &'a InvokeBody,
    headers: &HeaderMap,
    header_name: &str,
    max_meta_bytes: usize,
    label: &str,
    size_check: &impl Fn(usize) -> Result<(), String>,
) -> Result<Option<MetaAndBody<'a, T>>, String> {
    let meta_header = headers.get(header_name);
    match body {
        InvokeBody::Raw(bytes) => {
            let raw = meta_header
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| format!("{label} 原始请求体缺少元数据头 {header_name}"))?;
            let meta: T = decode_meta_header(raw, max_meta_bytes, label)?;
            size_check(bytes.len())?;
            Ok(Some((meta, Cow::Borrowed(bytes.as_slice()))))
        }
        InvokeBody::Json(v) => match meta_header {
            Some(hv) => {
                let raw = hv
                    .to_str()
                    .map_err(|_| format!("{label} 元数据头不是合法 ASCII"))?;
                let meta: T = decode_meta_header(raw, max_meta_bytes, label)?;
                let data = parse_json_bytes_array(v, label, size_check)?;
                Ok(Some((meta, Cow::Owned(data))))
            }
            None => Ok(None),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_meta_and_byte_array_decode_match_limits_and_errors() {
        let raw_json = br#"{"job":"j1"}"#;
        let b64 = base64::engine::general_purpose::STANDARD.encode(raw_json);
        let v: serde_json::Value = decode_meta_header(&b64, 1024, "pf_test").unwrap();
        assert_eq!(v["job"], "j1");
        assert!(decode_meta_header::<serde_json::Value>(&b64, 4, "pf_test").is_err());

        let check = |n: usize| {
            if n > 8 {
                Err("too big".to_string())
            } else {
                Ok(())
            }
        };
        let arr = serde_json::json!([0, 127, 255]);
        assert_eq!(
            parse_json_bytes_array(&arr, "pf_test", &check).unwrap(),
            vec![0, 127, 255]
        );
        assert!(parse_json_bytes_array(&serde_json::json!([256]), "pf_test", &check).is_err());
        assert!(parse_json_bytes_array(
            &serde_json::json!([1, 2, 3, 4, 5, 6, 7, 8, 9]),
            "pf_test",
            &check
        )
        .is_err());
    }
}
