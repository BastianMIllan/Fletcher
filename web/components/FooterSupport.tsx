"use client";

import { useState } from "react";
import SupportModal from "./SupportModal";

/* Footer "Support" entry. On phones the nav links (and their Support button) are
   hidden, so this is the mobile path into the support modal; on desktop it's a
   second, conventional place to find it. Styled by the .sc-footer-links rules. */
export default function FooterSupport() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)}>Support</button>
      {open && <SupportModal onClose={() => setOpen(false)} />}
    </>
  );
}
