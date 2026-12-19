import { render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { describe, expect, it } from "vitest";

import english from "../../../messages/en/marketing.json";
import { COMPANY_LEGAL_EMAIL, COMPANY_NAME, GITHUB_URL } from "@/lib/site";
import { SiteFooter } from "./site-footer";

describe("SiteFooter", () => {
  it("displays open-source maintainer details, privacy/terms links, and GitHub link", () => {
    render(
      <NextIntlClientProvider locale="en" messages={{ marketing: english }}>
        <SiteFooter />
      </NextIntlClientProvider>,
    );

    expect(screen.getByText(`Maintained by ${COMPANY_NAME}`)).toBeVisible();
    expect(screen.getByText(COMPANY_LEGAL_EMAIL)).toBeVisible();
    expect(screen.getAllByRole("link", { name: "Privacy Policy" }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole("link", { name: "Terms of Service" }).length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", GITHUB_URL);
  });
});
