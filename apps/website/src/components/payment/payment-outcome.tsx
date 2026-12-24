import { Container } from "@/components/ui/container";
import { PaymentSuccessContent } from "@/components/payments/payment-success-content";

export function PaymentOutcomePage() {
  return (
    <Container className="max-w-md py-16">
      <PaymentSuccessContent historyOnly />
    </Container>
  );
}
