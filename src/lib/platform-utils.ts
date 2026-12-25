/** 平台适配共享小工具：图像（platforms.ts）与视频（video-platforms.ts）共用同一口径 */
export const clean = (s?: string) =>
  (s ?? '')
    .trim()
    .replace(/[，,]\s*$/, '')
    .trim()
export const parts = (...xs: (string | undefined)[]) => xs.map(clean).filter(Boolean)
export const hasCJK = (s: string) => /[一-龥]/.test(s)
