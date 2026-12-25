import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// 打包后由 Electron 从本地文件打开，所以用相对路径
export default defineConfig({ base: "./", plugins: [react()] });
