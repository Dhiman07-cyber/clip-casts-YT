import { SignUp } from "@/components/auth/sign-up";
import { AuthFrame } from "@/components/auth/auth-frame";
import { authPagePath } from "@/lib/auth-redirect";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

const isLocalNoAuth =
  !["false", "0", "no"].includes((process.env.NEXT_PUBLIC_SELF_HOST ?? "true").toLowerCase()) &&
  !["false", "0", "no"].includes((process.env.LOCAL_NO_AUTH ?? "true").toLowerCase());

export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[]; email?: string | string[] }>;
}) {
  if (isLocalNoAuth) {
    redirect("/");
  }
  const t = await getTranslations("auth");
  // Keep an invitee's return path and email when they switch between the two pages.
  const otherPage = authPagePath("/sign-in", await searchParams);
  return (
    <AuthFrame
      footer={<>{t("signUpPage.hasAccount")}{" "}<Link href={otherPage} className="font-medium text-foreground underline-offset-4 hover:underline">{t("signUpPage.signIn")}</Link></>}
    >
      <SignUp />
    </AuthFrame>
  );
}
