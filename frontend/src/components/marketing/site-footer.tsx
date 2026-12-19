"use client";

import Image from "next/image";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";

import { catalogKey } from "@/i18n/config";
import { contentLangAttr } from "@/lib/localized-guides";
import { getMarketingLink, getMarketingLinks } from "@/lib/marketing-links";
import {
  COMPANY_LEGAL_EMAIL,
  COMPANY_NAME,
  GITHUB_URL,
  SOURCE_LICENSE_URL,
} from "@/lib/site";

const linkClassName = "hover:text-foreground transition-colors";

/** Crawlable footer shared by the landing page, SEO pages, and blog. */
export function SiteFooter() {
  const locale = useLocale();
  const t = useTranslations("marketing");
  const columns = [
    {
      id: "guides",
      heading: t("footer.columns.guides"),
      hrefs: getMarketingLinks("guide").map((link) => link.href),
    },
    {
      id: "compare",
      heading: t("footer.columns.compare"),
      hrefs: [...getMarketingLinks("comparison").map((link) => link.href), "/blog"],
    },
    {
      id: "product",
      heading: t("footer.columns.product"),
      hrefs: [
        ...getMarketingLinks("product").map((link) => link.href),
        "/sign-up",
        "/#pricing",
        "/examples",
        "/faq",
        "/affiliate",
        "/changelog",
        "/status",
        "/privacy",
        "/terms",
      ],
    },
  ];

  return (
    <footer className="border-t px-6 py-12">
      <div className="mx-auto grid max-w-6xl gap-10 sm:grid-cols-2 lg:grid-cols-[1.2fr_1fr_1fr_1fr]">
        <div>
          <Link href="/" className="flex items-center gap-2">
            <Image src="/logo.png" alt="Clips-Cast-YT" width={24} height={24} className="rounded-md dark:invert" />
            <span className="text-sm font-semibold" style={{ fontFamily: "var(--font-syne), system-ui" }}>
              Clips-Cast-YT
            </span>
          </Link>
          <p className="mt-3 max-w-xs text-xs leading-6 text-muted-foreground">
            Open-source self-hosted AI video clipping studio, local CPU transcription, niche analytics, MCP hub, and multi-channel YouTube publishing.
          </p>
          <p className="mt-1 max-w-xs text-xs leading-5 text-muted-foreground">
            {t.rich("footer.licenseNotice", {
              license: (text) => (
                <a href={SOURCE_LICENSE_URL} className="underline underline-offset-2 hover:text-foreground">{text}</a>
              ),
            })}
          </p>
          <p className="mt-2 max-w-xs text-xs leading-5 text-muted-foreground">
            Maintained by {COMPANY_NAME}
          </p>
          <p className="mt-0.5 max-w-xs text-xs leading-5 text-muted-foreground">
            Contact:{" "}
            <a href={`mailto:${COMPANY_LEGAL_EMAIL}`} className="underline underline-offset-2 hover:text-foreground">
              {COMPANY_LEGAL_EMAIL}
            </a>
          </p>
          <div className="mt-4 flex flex-wrap gap-x-4 gap-y-2 text-xs text-muted-foreground">
            <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className={linkClassName}>{t("footer.github")}</a>
            <Link href="/privacy" className={linkClassName}>Privacy Policy</Link>
            <Link href="/terms" className={linkClassName}>Terms of Service</Link>
          </div>
        </div>
        {columns.map((column) => (
          <nav key={column.id} aria-label={t("footer.columnLinks", { heading: column.heading })}>
            <p className="text-sm font-medium">{column.heading}</p>
            <ul className="mt-4 space-y-2.5 text-xs text-muted-foreground">
              {column.hrefs.map((href) => (
                <li key={href}>
                  <Link href={href} lang={contentLangAttr(getMarketingLink(href)?.languages, locale)} className={linkClassName}>{t(`links.${catalogKey(href)}.label`)}</Link>
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
    </footer>
  );
}
