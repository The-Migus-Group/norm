import { defineConfig } from "vite";
import { resolve } from "node:path";

export default defineConfig({
  build: {
    outDir: "dist/browser",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        "sign-in": resolve(import.meta.dirname, "src/browser/sign-in.ts"),
        resume: resolve(import.meta.dirname, "src/browser/resume.ts"),
        "email-verification": resolve(import.meta.dirname, "src/browser/email-verification.ts"),
      },
      output: {
        entryFileNames: "assets/[name].js",
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
});
