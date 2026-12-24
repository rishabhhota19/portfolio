import type { Metadata } from "next";
import { pageMetadata } from "@/lib/seo";
import { PageIntro } from "@/components/site/bits";
import { site } from "@/lib/content";

export const metadata: Metadata = pageMetadata({
  title: "Privacy",
  description: "What this site records about visits, chats, shared details and call requests, where it goes, and for how long.",
  path: "/privacy",
});

// Every sentence here describes what the code does today. Change the code and this page together: the chat's memory
// (agent/memory.py), the Sheet's columns (lib/server/sheets.ts, integrations/google-sheets/Code.gs), the summary
// (app/api/chat/end/route.ts), booking (lib/server/calendar.ts) and the model providers (cloudflare/gateway/routes.json).
export default function PrivacyPage() {
  return (
    <>
      <PageIntro label="Privacy" title={<>What this site <em className="text-accent">records.</em></>}>
        Plain and short: what is kept about your visit, where it goes, and for how long.
      </PageIntro>
      <div className="prose-journal mx-auto max-w-3xl px-5 sm:px-8">
        <h2>Every visit</h2>
        <p>
          To understand who reads this portfolio, each visit is logged once in my private Google Sheet: the
          pages you open and for how long, which links you click (résumé, LinkedIn, GitHub, email), where you came from
          (for example LinkedIn or Google — the site only, never the full link), your approximate location (city,
          region and country, from your IP address), the network you are on (your company or internet provider, looked
          up from the IP via IPinfo), your device type, operating system, browser, screen size, language and time zone,
          and your IP address.
        </p>
        <p>
          Your IP address is deleted from the sheet after 90 days; a one-way hash of it is kept to recognise repeat
          visits and stop abuse. The rest of a row stays until I delete it or you ask me to (below). No cookies
          are used for this — the visit is tied to your browser tab and forgotten when you close it.
        </p>

        <h2>If you chat with the agent (Dumbledore)</h2>
        <p>
          Your words stay in your browser tab, which sends your messages from this chat and the agent&apos;s last replies
          with each new question so the agent can follow it. To answer, the agent turns your question into numbers on its
          own server (Cloudflare Workers AI is the backup) to find the relevant parts of this site, a small Cloudflare model may read the message to tell
          what kind of question it is, and one free AI model writes the answer — on Groq, NVIDIA&apos;s API catalog,
          Google Gemini, Cloudflare Workers AI, OpenRouter or SambaNova, chosen by a small service of mine on
          Cloudflare. Another of these models may check the answer against the site&apos;s pages. This site doesn&apos;t
          store your messages; what each provider keeps is governed by its own terms.
        </p>
        <p>
          While a chat is open, the agent remembers each earlier question only as the titles and addresses of the site
          pages it read and the page it showed you, how many tokens it used, and a one-way fingerprint of each reply it
          sent (so a reply your browser sends back can be checked as one it really wrote) and of any message of yours a
          filter stopped by mistake (so it isn&apos;t stopped again) — never your words. That memory is
          kept for two hours after your last message, and deleted when you end the chat. The answer to a chat&apos;s first question may be
          kept to answer the same question again, under a one-way hash of the question, never the question itself; all
          such answers are deleted when I change the site. The server&apos;s logs, kept for about an hour, record which model answered and how long it took, not
          what was said.
        </p>
        <p>
          When the chat ends, the conversation goes once more to one of those models, which writes a short summary of
          what you asked. Only that summary is kept, with how many tokens the chat used: in the visit&apos;s row, on
          my dashboard, and for a day in Upstash Redis (so several chats in one visit share a row). If you
          mention your name, email, company or role in the chat, the summary picks them out and they go into the
          row&apos;s contact columns, so I can reply. When no summary is written (you only switched tabs, or the
          day&apos;s summaries are used up), the row says how many messages you sent, never what they said.
        </p>

        <h2>If you share your details</h2>
        <p>
          The name, email, company, role, phone number (optional) and note you type into “Share your details” go into
          the same row and onto my dashboard, and I get an email so I can reply (sent by Resend, or by my
          own Gmail through the Sheet). Your details are not sent to the AI models: the chat summary is only told that
          you filled in the form. Nothing else about you is ever looked up.
        </p>

        <h2>If you book a call</h2>
        <p>
          Your name, email, company and topic — and, if you booked from inside a chat, the AI summary of that chat — come
          to me: as a “pending” hold on my Google Calendar that only I can see, in an email to me from my own
          Gmail, in the visit&apos;s row and on my dashboard. If I approve, Google Calendar sends you the invite with a
          Meet link; the invite shows your topic, not the summary. If I decline, you get a short note from my Gmail.
          A request I haven&apos;t answered in two days lapses, and its hold is deleted.
        </p>

        <h2>Analytics and errors</h2>
        <p>
          My private dashboard on this site (signed in, not public) keeps the visit details, chat summaries
          and shared details on Cloudflare: daily counts for 40 days, the activity feed until newer events replace it,
          and shared details for up to 90 days. While a tab is open the site sends a small &ldquo;still here&rdquo;
          signal every 30 seconds to that Cloudflare service so the dashboard can show who is on the site right now;
          your network address is kept only as a salted hash, in memory, to limit how often it can send one.
        </p>
        <p>
          Cookieless page statistics come from Cloudflare Web Analytics and Umami; Umami records pages and events (such
          as “chat opened”) without the part of the address after the “?”, and respects your browser&apos;s “Do Not
          Track” setting. Errors are reported to Sentry without chat text or personal details. Hosting is on Vercel.
          Upstash Redis keeps the short-lived parts: rate limits, token counts, the chat memory and summaries above,
          the hashed IP for spotting repeat visits (90 days), and any Sheet write that failed, each for up to two days
          until it is sent again. A failed write is kept without your IP address, and without your phone number, which
          already reached me in the email about your details; only when that email could not be sent, so the
          Sheet&apos;s row has to carry it instead, does the kept write include the phone number.
        </p>

        <h2>Questions or deletion</h2>
        <p>
          Email <a href={`mailto:${site.email}`}>{site.email}</a> and your rows will be deleted.
        </p>
      </div>
    </>
  );
}
