import { ImageResponse } from "next/og";

// The home-screen icon for iPhones and iPads: the "R" mark of app/icon.svg, full-bleed (iOS rounds the corners itself).
// app/favicon.ico is the same mark at 16, 32 and 48 px, rendered once with this same ImageResponse.
export const size = { width: 180, height: 180 };
export const contentType = "image/png";

export default function AppleIcon() {
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", position: "relative", background: "#0c0c0e", color: "#f3efe6", fontSize: 112 }}>
        R
        <div style={{ position: "absolute", left: 124, top: 34, width: 29, height: 29, borderRadius: 29, background: "#cdae72" }} />
      </div>
    ),
    size,
  );
}
