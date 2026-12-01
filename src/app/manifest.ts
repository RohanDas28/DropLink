import type { MetadataRoute } from "next";
import { DEVELOPER_BRANDING } from "@/lib/config/branding";

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: `${DEVELOPER_BRANDING.appName} | ${DEVELOPER_BRANDING.brandByline}`,
    short_name: DEVELOPER_BRANDING.appName,
    description: DEVELOPER_BRANDING.appDescription,
    start_url: "/",
    display: "standalone",
    background_color: "#040907",
    theme_color: "#040907",
    icons: [
      {
        src: "/brand/droplink-icon-192.png",
        sizes: "192x192",
        type: "image/png",
      },
      {
        src: "/brand/droplink-icon-512.png",
        sizes: "512x512",
        type: "image/png",
      },
      {
        src: "/brand/droplink-logo.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
    ],
  };
}
