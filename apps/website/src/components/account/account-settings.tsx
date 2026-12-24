"use client";
import { VerificationNotice } from "@/components/forms/verification-notice";
import { useBn } from "../locale";
import { accountText as tr } from "@/lib/account-text";

import { useEffect, useState } from "react";

import { Button } from "@/components/ui/button";
import { TextField } from "@/components/forms/text-field";
import { useActiveBusiness } from "@/hooks/useActiveBusiness";
import { useAuth } from "@/components/providers/auth-provider";
import { fetchBusiness, updateBusiness } from "@/lib/api/account";
import { changePassword, updateProfile } from "@/lib/api/portal";

const BUSINESS_TYPES = [
  "Retail shop",
  "Grocery / mini market",
  "Clothing & footwear",
  "Electronics & appliances",
  "Cosmetics & personal care",
  "Hardware & building materials",
  "Other",
];

const CURRENCIES = ["BDT", "USD", "EUR", "GBP", "INR"];

function Card({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
      <h2 className="text-sm font-semibold text-slate-900">{title}</h2>
      <p className="mt-1 text-xs text-slate-500">{description}</p>
      <div className="mt-4">{children}</div>
    </div>
  );
}

export function AccountSettings() {
  const bn = useBn();
  const { user, refresh, onSignedOut } = useAuth();
  const { business: membership } = useActiveBusiness();
  const businessId = membership?.businessId ?? null;

  // Business settings
  const [bizName, setBizName] = useState(membership?.businessName ?? "");
  const [bizPhone, setBizPhone] = useState("");
  const [bizAddress, setBizAddress] = useState("");
  const [bizType, setBizType] = useState<string>(BUSINESS_TYPES[0]);
  const [bizCurrency, setBizCurrency] = useState<string>("BDT");
  const [bizLoaded, setBizLoaded] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const [bizMessage, setBizMessage] = useState<string | null>(null);
  const [bizOk, setBizOk] = useState(false);

  // Profile
  const [fullName, setFullName] = useState(user?.fullName ?? "");
  const [phone, setPhone] = useState(user?.phone ?? "");
  const [profileMessage, setProfileMessage] = useState<string | null>(null);
  const [profileOk, setProfileOk] = useState(false);

  // Password
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [passwordMessage, setPasswordMessage] = useState<string | null>(null);
  const [passwordOk, setPasswordOk] = useState(false);
  const [passwordBusy, setPasswordBusy] = useState(false);

  // Load the business profile for fields not exposed on the membership.
  useEffect(() => {
    if (!businessId) return;
    let cancelled = false;
    void fetchBusiness(businessId).then((result) => {
      if (cancelled) return;
      const business = result.data?.business;
      if (
        !result.ok ||
        business?.id !== businessId ||
        !business.name ||
        !business.currency
      ) {
        setLoadFailed(true);
        return;
      }
      setBizName(business.name);
      setBizPhone(business.phone ?? "");
      setBizAddress(business.address ?? "");
      setBizType(business.businessType ?? "");
      setBizCurrency(business.currency);
      setBizLoaded(true);
    });
    return () => {
      cancelled = true;
    };
  }, [businessId, attempt]);

  async function saveBusiness() {
    if (!businessId || !bizLoaded) return;
    setBizMessage(null);
    const result = await updateBusiness(businessId, {
      name: bizName.trim(),
      phone: bizPhone.trim() || undefined,
      address: bizAddress.trim() || undefined,
      businessType: bizType || undefined,
      currency: bizCurrency,
    });
    setBizOk(result.ok);
    setBizMessage(result.message);
  }

  async function saveProfile() {
    setProfileMessage(null);
    const result = await updateProfile({
      fullName: fullName.trim(),
      phone: phone.trim() || undefined,
    });
    setProfileOk(result.ok);
    setProfileMessage(result.message);
    if (result.ok) await refresh();
  }

  async function savePassword() {
    setPasswordMessage(null);
    setPasswordBusy(true);
    const result = await changePassword(currentPassword, newPassword);
    setPasswordBusy(false);
    setPasswordOk(result.ok);
    setPasswordMessage(result.message);
    if (result.ok) {
      // All sessions were revoked server-side — sign out locally too.
      setTimeout(() => onSignedOut(), 2500);
    }
  }

  return (
    <div className="space-y-8">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight text-slate-900">
          {bn ? "সেটিংস" : tr(bn, "Settings")}
        </h1>
        <p className="mt-1 text-sm text-slate-500">
          {bn
            ? "ব্যবসার তথ্য, প্রোফাইল ও অ্যাকাউন্টের নিরাপত্তা।"
            : "Business details, your profile, and account security."}
        </p>
      </div>

      {user && !user.emailVerified ? <VerificationNotice /> : null}

      <Card
        title={tr(bn, "Business settings")}
        description={tr(bn, "Shown on invoices and used for currency display.")}
      >
        {!businessId ? (
          <p>{bn ? "আগে ব্যবসা যোগ করুন।" : "Create a business first."}</p>
        ) : loadFailed ? (
          <p role="alert">
            {bn ? "ব্যবসার তথ্য লোড হয়নি।" : "Business settings unavailable."}{" "}
            <button
              className="underline min-h-9"
              onClick={() => {
                setLoadFailed(false);
                retry((n) => n + 1);
              }}
            >
              {bn ? "আবার চেষ্টা করুন" : "Retry"}
            </button>
          </p>
        ) : !bizLoaded ? (
          <p role="status">{bn ? "লোড হচ্ছে…" : "Loading…"}</p>
        ) : (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <TextField
                id="settings-biz-name"
                label="Business name"
                value={bizName}
                onChange={(event) => setBizName(event.target.value)}
              />
              <TextField
                id="settings-biz-phone"
                label="Phone"
                value={bizPhone}
                onChange={(event) => setBizPhone(event.target.value)}
              />
              <TextField
                id="settings-biz-address"
                label="Address"
                value={bizAddress}
                onChange={(event) => setBizAddress(event.target.value)}
              />
              <div>
                <label
                  htmlFor="settings-biz-type"
                  className="block text-sm font-medium text-slate-700"
                >
                  {bn ? "ব্যবসার ধরন" : "Business type"}
                </label>
                <select
                  id="settings-biz-type"
                  value={bizType}
                  onChange={(event) => setBizType(event.target.value)}
                  className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:outline-2 focus:outline-indigo-600"
                >
                  {!BUSINESS_TYPES.includes(bizType) && (
                    <option value={bizType}>
                      {bizType || (bn ? "বেছে নিন" : "Select a type")}
                    </option>
                  )}
                  {BUSINESS_TYPES.map((type) => (
                    <option key={tr(bn, type)} value={tr(bn, type)}>
                      {tr(bn, type)}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="settings-biz-currency"
                  className="block text-sm font-medium text-slate-700"
                >
                  {bn ? "মুদ্রা" : "Currency"}
                </label>
                <select
                  id="settings-biz-currency"
                  value={bizCurrency}
                  onChange={(event) => setBizCurrency(event.target.value)}
                  className="mt-1.5 block w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm focus:outline-2 focus:outline-indigo-600"
                >
                  {!CURRENCIES.includes(bizCurrency) && (
                    <option value={bizCurrency}>{bizCurrency}</option>
                  )}
                  {CURRENCIES.map((code) => (
                    <option key={code} value={code}>
                      {code}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="mt-4 flex items-center gap-3">
              <Button onClick={saveBusiness} disabled={!businessId}>
                {bn ? "ব্যবসার সেটিংস সংরক্ষণ করুন" : "Save business settings"}
              </Button>
              {bizMessage ? (
                <p
                  className={
                    bizOk ? "text-sm text-green-700" : "text-sm text-red-600"
                  }
                  role="status"
                >
                  {bizMessage}
                </p>
              ) : null}
            </div>
          </>
        )}
      </Card>

      <Card
        title={tr(bn, "Your profile")}
        description={tr(bn, "How your name appears in ezPos.")}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            id="settings-full-name"
            label="Full name"
            value={fullName}
            onChange={(event) => setFullName(event.target.value)}
          />
          <TextField
            id="settings-phone"
            label="Phone"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
          />
        </div>
        <div className="mt-4 flex items-center gap-3">
          <Button onClick={saveProfile}>
            {bn ? "প্রোফাইল সংরক্ষণ করুন" : "Save profile"}
          </Button>
          {profileMessage ? (
            <p
              className={
                profileOk ? "text-sm text-green-700" : "text-sm text-red-600"
              }
              role="status"
            >
              {profileMessage}
            </p>
          ) : null}
        </div>
      </Card>

      <Card
        title={tr(bn, "Password")}
        description={tr(
          bn,
          "Changing your password signs you out everywhere for security.",
        )}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <TextField
            id="settings-current-password"
            label="Current password"
            type="password"
            autoComplete="current-password"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
          <TextField
            id="settings-new-password"
            label="New password"
            type="password"
            autoComplete="new-password"
            hint="At least 8 characters."
            value={newPassword}
            onChange={(event) => setNewPassword(event.target.value)}
          />
        </div>
        <div className="mt-4 flex items-center gap-3">
          <Button
            onClick={savePassword}
            disabled={passwordBusy || newPassword.length < 8}
          >
            {passwordBusy ? tr(bn, "Updating…") : tr(bn, "Change password")}
          </Button>
          {passwordMessage ? (
            <p
              className={
                passwordOk ? "text-sm text-green-700" : "text-sm text-red-600"
              }
              role="status"
            >
              {passwordMessage}
            </p>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
