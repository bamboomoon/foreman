import { defineConfig } from "vite";

// 主进程连同后台代码打成一个文件，只有 electron 留在外面
export default defineConfig({
  build: { ssr: "electron/main.ts", outDir: "dist-main", target: "node22", rollupOptions: { external: ["electron"] } },
  ssr: { noExternal: true },
});
