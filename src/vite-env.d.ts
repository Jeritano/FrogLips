/// <reference types="vite/client" />

// Narrow import of the shared security manifest (see src/lib/secret-redact.ts).
declare module "*/security-manifest.json?secret-patterns" {
  export const secretPatterns: (typeof import("../src-tauri/security-manifest.json"))["secretPatterns"];
}
