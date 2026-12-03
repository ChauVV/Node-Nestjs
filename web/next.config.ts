import { join } from "node:path";
import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    // Root = repo: web cần import ../lessons (roadmap.json + .md). Package vẫn resolve từ web/node_modules.
    root: join(__dirname, ".."),
    rules: {
      // import.meta.glob(..., { query: "?raw" }) trong lib/lessons.ts -> nội dung .md dạng chuỗi
      "*.md": { condition: { query: "?raw" }, type: "text" },
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
