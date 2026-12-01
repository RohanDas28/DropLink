import { describe, expect, it } from "vitest";
import {
  getPeerSigilForName,
  pickRandomWizardPeerName,
  WIZARD_PEER_NAMES,
} from "@/lib/identity/wizard-identities";

describe("Wizard Peer Identities & Sigils", () => {
  it("provides 20 to 50 unique randomized names and deterministic sigils", () => {
    expect(WIZARD_PEER_NAMES.length).toBeGreaterThanOrEqual(20);
    expect(WIZARD_PEER_NAMES.length).toBeLessThanOrEqual(50);
    expect(new Set(WIZARD_PEER_NAMES).size).toBe(WIZARD_PEER_NAMES.length);

    const first = pickRandomWizardPeerName();
    expect(WIZARD_PEER_NAMES).toContain(first);

    for (let i = 0; i < 10; i++) {
      const next = pickRandomWizardPeerName(first);
      expect(next).not.toBe(first);
      expect(WIZARD_PEER_NAMES).toContain(next);
    }

    const sigilA1 = getPeerSigilForName("Alden Brightcloak");
    const sigilA2 = getPeerSigilForName("alden brightcloak ");
    const sigilB = getPeerSigilForName("Lyra Moonwhisper");
    expect(sigilA1).toEqual(sigilA2);
    expect(sigilA1.sigilId).not.toBe(sigilB.sigilId);
  });
});
