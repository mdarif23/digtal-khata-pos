"use client";
import { track } from "@/lib/events";

import { useBn } from "../locale";
import { label as t } from "@/lib/labels";
import { useSyncExternalStore, useState } from "react";
import { useRouter } from "next/navigation";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { TextField } from "@/components/forms/text-field";
import { signUpSchema, type SignUpValues } from "@/lib/validations/auth";
import { signIn, signUp } from "@/lib/api/auth";
import { useAuth } from "@/components/providers/auth-provider";

const OPERATING_MODES = [
  {
    value: "physical_only",
    label: "Physical shop",
    hint: "Counter sales at a store.",
  },
  {
    value: "online_only",
    label: "Online only",
    hint: "Sell through WooCommerce or a storefront.",
  },
  {
    value: "omnichannel",
    label: "Both",
    hint: "Physical + online side by side.",
  },
] as const;

type OperatingMode = (typeof OPERATING_MODES)[number]["value"];

export function SignUpForm() {
  const bn = useBn();
  const router = useRouter();
  const { onSignedIn } = useAuth();
  const [serverError, setServerError] = useState<string | null>(null);
  const [selectedMode, setOperatingMode] = useState<OperatingMode>();
  const stored = useSyncExternalStore(
    () => () => {},
    () => sessionStorage.getItem("ez-mode"),
    () => null,
  );
  const operatingMode =
    selectedMode ??
    (stored === "online_only" || stored === "omnichannel"
      ? stored
      : "physical_only");
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<SignUpValues>({
    resolver: zodResolver(signUpSchema),
    defaultValues: {
      fullName: "",
      businessName: "",
      email: "",
      phone: "",
      password: "",
      confirmPassword: "",
    },
  });

  return (
    <form
      noValidate
      onSubmit={handleSubmit(async (values) => {
        setServerError(null);
        // 1. Create the account.
        const registered = await signUp({
          fullName: values.fullName,
          email: values.email,
          password: values.password,
          phone: values.phone || undefined,
        });
        if (!registered.ok) {
          setServerError(registered.message);
          return;
        }
        track("signup_completed");
        sessionStorage.setItem("ez-mode", operatingMode);
        sessionStorage.setItem("ez-new-business", values.businessName);
        // 2. Sign in to establish the session.
        const session = await signIn({
          email: values.email,
          password: values.password,
        });
        if (!session.ok) {
          // Account exists — send the user to sign-in rather than faking it.
          router.push("/sign-in?registered=1");
          return;
        }
        await onSignedIn();
        // Carry the intended business name and operating model into the
        // dashboard's setup form.
        const query = new URLSearchParams({
          mode: operatingMode,
        });
        router.push(`/dashboard?${query.toString()}`);
      })}
      className="space-y-5"
    >
      {serverError ? (
        <Alert tone="warning" title={t(bn, "Registration failed")} role="alert">
          {serverError}{" "}
          <a className="underline" href="/sign-in">
            {bn ? "লগইন করুন" : "Sign in"}
          </a>
        </Alert>
      ) : null}

      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          id="fullName"
          label="Full name"
          autoComplete="name"
          placeholder="Arif Hossain"
          error={errors.fullName?.message}
          {...register("fullName")}
        />
        <TextField
          id="businessName"
          label="Business name"
          autoComplete="organization"
          placeholder="Arif General Store"
          error={errors.businessName?.message}
          {...register("businessName")}
        />
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          id="email"
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@example.com"
          error={errors.email?.message}
          {...register("email")}
        />
        <TextField
          id="phone"
          label="Phone (optional)"
          type="tel"
          autoComplete="tel"
          placeholder="+880 1XXX-XXXXXX"
          error={errors.phone?.message}
          {...register("phone")}
        />
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          id="password"
          label="Password"
          type="password"
          autoComplete="new-password"
          hint="Use at least 8 characters."
          error={errors.password?.message}
          {...register("password")}
        />
        <TextField
          id="confirmPassword"
          label="Confirm password"
          type="password"
          autoComplete="new-password"
          error={errors.confirmPassword?.message}
          {...register("confirmPassword")}
        />
      </div>

      <fieldset>
        <legend className="text-sm font-medium text-slate-700">
          {t(bn, "How will you sell?")}
        </legend>
        <div className="mt-2 grid gap-2 sm:grid-cols-3">
          {OPERATING_MODES.map((option) => (
            <button
              key={option.value}
              type="button"
              aria-pressed={operatingMode === option.value}
              onClick={() => setOperatingMode(option.value)}
              className={
                operatingMode === option.value
                  ? "rounded-xl border-2 border-indigo-600 bg-indigo-50 p-3 text-left"
                  : "rounded-xl border border-slate-300 p-3 text-left hover:border-slate-400"
              }
            >
              <span className="block text-sm font-medium text-slate-900">
                {t(bn, option.label)}
              </span>
              <span className="mt-0.5 block text-xs text-slate-600">
                {t(bn, option.hint)}
              </span>
            </button>
          ))}
        </div>
        <p className="mt-1.5 text-xs text-slate-600">
          {bn
            ? "পরে ব্যবসার সেটিং থেকে পরিবর্তন করতে পারবেন।"
            : "You can review this later in Business Operations."}
        </p>
      </fieldset>

      <p className="text-xs leading-5 text-slate-600">
        {bn
          ? "পরের ধাপে ব্যবসার নাম নিশ্চিত করুন।"
          : "Confirm the business name on your dashboard after registration."}
      </p>

      <Button
        type="submit"
        size="lg"
        className="w-full"
        disabled={isSubmitting}
      >
        {isSubmitting ? t(bn, "Creating account…") : t(bn, "Create account")}
      </Button>
    </form>
  );
}
