import { notFound } from "next/navigation.js";
import { UnavailableView } from "../../../../components/views.js";
import { readCommunity } from "../../../../lib/reads.js";
import { readRulesTestWebConfig } from "../../../../lib/rules-test-web.js";

export const dynamic = "force-dynamic";
export const metadata = { title: "Rules test" };

export default async function RulesTestPage(props: { params: Promise<{ mint: string }> }) {
  // Flag off, or member sign-in off: the page does not exist, and nothing is read for it.
  const config = await readRulesTestWebConfig();
  if (!config) return notFound();
  const result = await readCommunity((await props.params).mint);
  if (!result.ok) return result.reason === "not_found" ? notFound() : <UnavailableView />;
  const community = { mint: result.data.mint, name: result.data.name };
  const base = `/c/${encodeURIComponent(community.mint)}`;
  // Keep provider imports out of every page where the test is off.
  const { RulesTestProvider } = await import("../../../../components/rules-test-provider.js");
  return (
    <>
      <nav className="community-nav" aria-label="Community">
        <a href={base}>Overview</a>
        <a href={`${base}/about`}>Project context</a>
        <a href={`${base}/join`}>Get started</a>
        <a href={`${base}/me`}>Your account</a>
      </nav>
      <RulesTestProvider appId={config.appId} community={community} />
    </>
  );
}
