import type { Metadata } from "next";
import { Suspense } from "react";
import { PaymentOutcomePage } from "@/components/payment/payment-outcome";

export const metadata: Metadata = {
  title: "Payment status",
  description: "Review your ezPos payment status.",
  robots: { index: false },
};

export default function PaymentCanceledPage() {
  return (
    <Suspense>
      <PaymentOutcomePage />
    </Suspense>
  );
}
