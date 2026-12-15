"use client";

import Link from "next/link";
import { useBn } from "../locale";
import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/forms/text-field";
import { resetPassword } from "@/lib/api/account";

const schema = z.object({
  password: z
    .string()
    .min(8, "Use at least 8 characters")
    .max(128, "Use at most 128 characters"),
  confirmPassword: z.string(),
});
type Values = z.infer<typeof schema>;

function ResetPasswordContent() {
  const bn = useBn();
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get("token");
  const [serverError, setServerError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<Values>({
    resolver: zodResolver(
      schema.refine((values) => values.password === values.confirmPassword, {
        path: ["confirmPassword"],
        message: "Passwords do not match",
      }),
    ),
    defaultValues: { password: "", confirmPassword: "" },
  });

  if (!token) {
    return (
      <Alert
        tone="warning"
        title={bn ? "অসম্পূর্ণ লিংক" : "Link incomplete"}
        role="alert"
      >
        {bn
          ? "ইমেইলের সঠিক লিংক ব্যবহার করুন।"
          : "Use the reset link from your email."}
        <Link className="block underline mt-2" href="/forgot-password">
          {bn ? "নতুন লিংক নিন" : "Request another link"}
        </Link>
      </Alert>
    );
  }

  return (
    <form
      noValidate
      onSubmit={handleSubmit(async (values) => {
        setServerError(null);
        const result = await resetPassword(token, values.password);
        if (!result.ok) {
          setServerError(
            bn
              ? result.status === 0
                ? "সংযোগ পরীক্ষা করে আবার চেষ্টা করুন।"
                : "আবার চেষ্টা করুন। লিংকের মেয়াদ শেষ হলে নতুন লিংক নিন।"
              : result.message,
          );
          return;
        }
        router.push("/sign-in?reset=1");
      })}
      className="space-y-5"
    >
      {serverError ? (
        <Alert
          tone="warning"
          title={bn ? "পাসওয়ার্ড বদলানো যায়নি" : "Reset failed"}
          role="alert"
        >
          {serverError}
          <Link className="block underline mt-2" href="/forgot-password">
            {bn ? "নতুন লিংক নিন" : "Request another link"}
          </Link>
        </Alert>
      ) : null}
      <TextField
        id="reset-password"
        label="New password"
        type="password"
        autoComplete="new-password"
        hint="Use at least 8 characters."
        error={errors.password?.message}
        {...register("password")}
      />
      <TextField
        id="reset-confirm"
        label="Confirm new password"
        type="password"
        autoComplete="new-password"
        error={errors.confirmPassword?.message}
        {...register("confirmPassword")}
      />
      <Button
        type="submit"
        size="lg"
        className="w-full"
        disabled={isSubmitting}
      >
        {bn
          ? isSubmitting
            ? "বদলানো হচ্ছে…"
            : "পাসওয়ার্ড বদলান"
          : isSubmitting
            ? "Updating…"
            : "Update password"}
      </Button>
    </form>
  );
}

export function ResetPasswordForm() {
  return (
    <Suspense fallback={null}>
      <ResetPasswordContent />
    </Suspense>
  );
}
