"use client";

import Script from "next/script";
import { usePathname } from "next/navigation";
import site from "@/content/site.json";
import { isPrivatePath } from "@/lib/private";

// Both cookieless, each off until its env var is set: Cloudflare Web Analytics for traffic, Umami for custom events
// (chat opened, lead submitted, …).
const beaconToken = process.env.NEXT_PUBLIC_CF_BEACON_TOKEN;
const umamiId = process.env.NEXT_PUBLIC_UMAMI_WEBSITE_ID;

/** The analytics scripts, loaded when the browser is idle so they never compete with the page. Never on the private
 * pages: the booking decision page's link carries the token that approves a call, and the chat inside the 3D page
 * would count every view twice (the 3D page has its own). Umami is told to leave the query string out of what it
 * records, so no address's parameters ever reach it. */
export function Analytics() {
  const pathname = usePathname();
  if (isPrivatePath(pathname)) return null;
  return (
    <>
      {beaconToken ? (
        <Script
          strategy="lazyOnload"
          src="https://static.cloudflareinsights.com/beacon.min.js"
          data-cf-beacon={JSON.stringify({ token: beaconToken })}
        />
      ) : null}
      {umamiId ? (
        <Script
          strategy="lazyOnload"
          src="https://cloud.umami.is/script.js"
          data-website-id={umamiId}
          data-domains={new URL(site.url).hostname}
          data-do-not-track="true"
          data-exclude-search="true"
          data-exclude-hash="true"
        />
      ) : null}
    </>
  );
}
