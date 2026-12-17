/* ===== On-demand third-party libraries (pinned versions with Subresource Integrity) ===== */
const LIBS = {
  PDFLib: { src: 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/dist/pdf-lib.min.js', integrity: 'sha384-weMABwrltA6jWR8DDe9Jp5blk+tZQh7ugpCsF3JwSA53WZM9/14PjS5LAJNHNjAI' },
  JSZip: { src: 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js', integrity: 'sha384-+mbV2IY1Zk/X1p/nWllGySJSUN8uMs+gUAN10Or95UBH0fpj6GfKgPmgC5EXieXG' },
  Tesseract: { src: 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js' },
};
const pending = {};
export function loadLib(name) {
  if (globalThis[name]) return Promise.resolve(globalThis[name]);
  const lib = LIBS[name];
  return pending[name] ||= new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = lib.src; s.async = true; s.crossOrigin = 'anonymous';
    if (lib.integrity) s.integrity = lib.integrity;
    s.onload = () => globalThis[name] ? resolve(globalThis[name]) : reject(new Error(`${name} did not load correctly.`));
    s.onerror = () => { delete pending[name]; s.remove(); reject(new Error(`Could not load a required component (${name}). Check your connection and try again.`)); };
    document.head.append(s);
  });
}
export const getPDFLib = () => loadLib('PDFLib');
export const getJSZip = () => loadLib('JSZip');
export const getTesseract = () => loadLib('Tesseract');
