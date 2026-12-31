import { copyFile } from "node:fs/promises";

// Vercel rewrites /app routes to this static twin so the document never
// invokes the spa.ts serverless function.
const source = "dist/public/index.html";
const destination = "dist/public/app.html";

await copyFile(source, destination);
console.log(`[app-shell] copied ${source} -> ${destination}`);
