import { Suspense } from "react";
import { ResetPassword } from "@/components/auth/reset-password";
import { AuthFrame } from "@/components/auth/auth-frame";
import Link from "next/link";
import { redirect } from "next/navigation";
import { getTranslations } from "next-intl/server";

const isLocalNoAuth =
  !["false", "0", "no"].includes((process.env.NEXT_PUBLIC_SELF_HOST ?? "true").toLowerCase()) &&
  !["false", "0", "no"].includes((process.env.LOCAL_NO_AUTH ?? "true").toLowerCase());

export default async function ResetPasswordPage() {
  if (isLocalNoAuth) {
    redirect("/");
  }
  const t = await getTranslations("auth");
  return (
    <AuthFrame
      footer={<>{t("resetPage.back")}{" "}<Link href="/sign-in" className="font-medium text-foreground underline-offset-4 hover:underline">{t("resetPage.signIn")}</Link></>}
    >
      <Suspense>
        <ResetPassword />
      </Suspense>
    </AuthFrame>
  );
}
