import type { MetadataRoute } from "next";

import { readChangelog } from "@/lib/changelog";
import { getSiteUrl } from "@/lib/site";

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const siteUrl = getSiteUrl();
  const latestChangelog = readChangelog()[0];
  if (!latestChangelog) {
    throw new Error("CHANGELOG.md has no dated sections");
  }
  const changelogUpdated = new Date(`${latestChangelog.date}T00:00:00.000Z`);

  return [
    {
      url: siteUrl,
      lastModified: changelogUpdated,
      changeFrequency: "weekly",
      priority: 1,
    },
    {
      url: `${siteUrl}/changelog`,
      lastModified: changelogUpdated,
      changeFrequency: "weekly",
      priority: 0.5,
    },
  ];
}
