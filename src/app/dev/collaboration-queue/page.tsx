import { notFound } from "next/navigation";
import { localQueueApiEnabled } from "@/lib/collaborationQueue/localGate";
import { LocalQueuePanel } from "./panel";

export const dynamic = "force-dynamic";

/** This page and its API are unavailable in production builds. */
export default function LocalQueueTestPage() {
  if (!localQueueApiEnabled(process.env)) notFound();
  return <LocalQueuePanel />;
}
