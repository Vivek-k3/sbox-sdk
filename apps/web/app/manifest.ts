import type { MetadataRoute } from "next";

const manifest = (): MetadataRoute.Manifest => ({
  background_color: "#0a0a0b",
  description: "One TypeScript API for every sandbox provider.",
  display: "standalone",
  icons: [
    { sizes: "192x192", src: "/icon-192.png", type: "image/png" },
    { sizes: "512x512", src: "/icon-512.png", type: "image/png" },
    {
      purpose: "maskable",
      sizes: "512x512",
      src: "/icon-maskable-512.png",
      type: "image/png",
    },
  ],
  name: "Sandbox SDK",
  short_name: "Sandbox SDK",
  start_url: "/",
  theme_color: "#0a0a0b",
});

export default manifest;
