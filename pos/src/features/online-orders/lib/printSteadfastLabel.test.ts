import { describe, expect, it } from "vitest";
import type { OrderShipment } from "../types/onlineOrders.types";
import { buildSteadfastLabel } from "./printSteadfastLabel";

const recipient = {
  invoiceNumber: "ORDER-15",
  shippingName: "<script>unsafe()</script> & Recipient",
  shippingPhone: "+880 1700-000001",
  shippingAddress: "১২ টেস্ট রোড",
  shippingArea: "Banani",
  shippingCity: "Dhaka",
};
const shipment: OrderShipment = {
  id: 5, saleId: 15, courierName: "Steadfast", courierService: null,
  trackingNumber: "TRACK123", shipmentDate: null, expectedDeliveryDate: null,
  shippingCost: 0, status: "preparing", notes: null, referenceUrl: null,
  courierProvider: "steadfast", courierBookingState: "booked",
  courierInvoice: "EZ-5-15-abcd", courierConsignmentId: "972345", courierCodAmount: 400,
};

describe("Steadfast shipping label", () => {
  it("prints the saved booking as a 4 × 6 label and encodes recipient text safely", () => {
    const html = buildSteadfastLabel(recipient, shipment);
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(html).toContain("size: 4in 6in");
    expect(doc.body.textContent).toContain(recipient.shippingName);
    expect(doc.querySelector("script")).toBeNull();
    for (const value of ["ORDER-15", "TRACK123", "EZ-5-15-abcd", "972345", "01700000001", "১২ টেস্ট রোড, Banani, Dhaka", "400"]) {
      expect(doc.body.textContent).toContain(value);
    }
    expect(doc.querySelectorAll(".tracking svg rect").length).toBeGreaterThan(1);
  });

  it("prints recovered bookings by merchant invoice and rejects unconfirmed bookings", () => {
    const html = buildSteadfastLabel(recipient, { ...shipment, trackingNumber: null, courierConsignmentId: null });
    expect(html).toContain(shipment.courierInvoice);
    expect(html).not.toContain("<svg");
    expect(() => buildSteadfastLabel(recipient, { ...shipment, courierBookingState: "review" })).toThrow("confirmed Steadfast booking");
  });
});
