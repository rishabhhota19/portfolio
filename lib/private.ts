import site from "@/content/site.json";

/** Pages that aren't part of the public site (content/site.json "private": the dashboard, the chat inside the 3D page,
 * the booking decision page). No analytics, no visit tracking and no visitor chat run on them. */
export const isPrivatePath = (path: string) => site.private.some((p) => path === p || path.startsWith(`${p}/`));
