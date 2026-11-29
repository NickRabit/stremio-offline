/// <reference types="vite/client" />
// Vite's client types declare the stylesheet and asset imports. TypeScript 7 checks
// side-effect imports such as `import "./style.css"` and needs them declared.

declare const __APP_VERSION__: string;
