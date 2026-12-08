import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import QRCode from "qrcode";
import { formatCurrency } from "@/lib/format.js";

export function BanglaQrPaymentCode({ payload, amount }: { payload: string; amount: number }) {
  const { t } = useTranslation();
  const [image, setImage] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let active = true;
    void QRCode.toDataURL(payload, { width: 288, margin: 4, errorCorrectionLevel: "M" })
      .then((url) => { if (active) setImage(url); })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [payload]);

  return (
    <figure className="grid justify-items-center gap-1 py-2">
      <figcaption className="font-medium">
        {t("payment:scanVerifiedBanglaQr", { defaultValue: "Scan Bangla QR to pay {{amount}}", amount: formatCurrency(amount) })}
      </figcaption>
      {image ? <img width={216} height={216} className="rounded bg-white" src={image} alt="Bangla QR" />
        : failed ? <p className="text-destructive">{t("payment:qrRenderFailed", { defaultValue: "Unable to display the QR. Reload this checkout to try again." })}</p> : null}
    </figure>
  );
}
