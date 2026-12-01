import { breatherActionCost, formatBreatherRoll, headshotAttackPenalty, headshotDamageMultiplier, maxRollModifier } from "./character-files.js";

export function createSheetChatPoster(campaignId, sheet) {
  const board = "/pirate-campaigns/campaigns/" + encodeURIComponent(campaignId) + "/board/";
  return async (resource, body) => {
    const response = await fetch(board + resource, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, ...sheet }),
    });
    if (response.ok) return response.json();
    const data = await response.json().catch(() => ({}));
    throw new Error(data.message || "Could not post to chat.");
  };
}

export function SheetInitiativeButton({ value, className }) {
  const h = React.createElement;
  const [status, setStatus] = React.useState("");
  React.useEffect(() => {
    function receive(event) {
      if (event.origin !== window.location.origin || event.source !== window.parent ||
        event.data?.type !== "pirate-turn-order-result") return;
      setStatus(event.data.error || "Added to Turn Order");
    }
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, []);
  return h(React.Fragment, null, h("button", {
    type: "button", className, disabled: status === "Adding" || !Number.isFinite(Number(value)),
    onClick() {
      setStatus("Adding");
      window.parent.postMessage({ type: "pirate-turn-order-add", value: Number(value) }, window.location.origin);
    },
  }, "Add to Turn Order"), h("small", { role: "status" }, status));
}

export function usePerformAction({ post, endurance, minEndurance = 0, target, breatherStats, onPerformed }) {
  const pending = React.useRef(false);
  const [busy, setBusy] = React.useState(false);
  async function perform(ability, cost) {
    if (pending.current) throw new Error("An action is already being performed.");
    pending.current = true;
    setBusy(true);
    try {
      const targetToken = target && { tokenId: target.tokenId, sceneId: target.sceneId, activeRevision: target.activeRevision };
      const breather = breatherActionCost(ability.name) ? breatherStats : undefined;
      const result = await post("perform-action", { ...ability, cost, endurance, minEndurance, target: targetToken, breather });
      onPerformed(result.endurance);
      return result;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return { endurance, minEndurance, busy, perform };
}

export function ShareConditionButton({ condition, post }) {
  const h = React.createElement;
  const [status, setStatus] = React.useState("");
  const posting = React.useRef(false);
  return h("div", { className: "ability-share" },
    h("button", {
      type: "button", disabled: status === "Sending", "aria-label": `Send ${condition.name} to chat`,
      async onClick() {
        if (posting.current) return;
        posting.current = true;
        setStatus("Sending");
        try {
          await post("conditions", {
            name: condition.name,
            description: condition.description ?? "",
            source: condition.hasSource ? condition.source ?? "" : "",
            stacks: condition.hasStack ? Number(condition.stacks ?? 1) : undefined,
          });
          setStatus("Sent to chat");
        } catch (problem) {
          setStatus(problem.message);
        } finally {
          posting.current = false;
        }
      },
    }, "Send to Chat"), h("span", { role: "status" }, status));
}

export function ShareAbilityButton({ ability, metadata, costs, post, action }) {
  const [status, setStatus] = React.useState("");
  const [manualCost, setManualCost] = React.useState("");
  const posting = React.useRef(false);
  const listedCost = ability.enduranceCost;
  const fixedCost = listedCost == null ? 0 : Number(listedCost);
  const variableCost = !Number.isFinite(fixedCost) || fixedCost < 0;
  const cost = variableCost ? manualCost === "" ? NaN : Number(manualCost) : fixedCost;
  const validCost = Number.isFinite(cost) && cost >= 0;
  const available = action ? Math.max(0, action.endurance - action.minEndurance) : 0;
  const insufficient = action && validCost && cost > available;
  const exhausts = action && validCost && cost > 0 && action.endurance - cost === 0;

  async function send(perform = false) {
    if (posting.current) return;
    posting.current = true;
    setStatus("Sending");
    try {
      const entry = {
        name: ability.name,
        description: ability.description ?? "",
        source: metadata,
        costs: costs.map(([label, value]) => ({ label, value: String(value) })),
      };
      if (perform) {
        const { recovery } = await action.perform(entry, cost);
        setStatus(recovery ? formatBreatherRoll(recovery) : "Action performed");
      } else {
        await post("abilities", entry);
        setStatus("Sent to chat");
      }
    } catch (problem) {
      setStatus(problem.message);
    } finally {
      posting.current = false;
    }
  }

  const h = React.createElement;
  return h("div", { className: "ability-share" },
    h("button", {
      type: "button", disabled: status === "Sending", onClick: () => send(),
      "aria-label": `Send ${ability.name} to chat`,
    }, "Send to Chat"),
    action && h("div", { className: "ability-perform" },
      variableCost && h("label", null, `Endurance cost (${listedCost})`,
        h("input", { type: "number", min: 0, step: "any", value: manualCost, onChange: event => setManualCost(event.target.value) })),
      insufficient && h("small", { className: "ability-endurance-warning" }, `Needs ${cost} Endurance. You can spend ${available}.`),
      !insufficient && exhausts && h("small", { className: "ability-endurance-warning" }, "This action leaves you at 0 Endurance."),
      h("button", {
        type: "button", disabled: action.busy || !validCost || insufficient || status === "Sending",
        onClick: () => send(true), "aria-label": `Perform ${ability.name}`,
      }, "Perform Action")),
    h("span", { role: "status" }, status));
}

export function SheetRollOptions() {
  const h = React.createElement;
  return h(React.Fragment, null,
    h("label", null, "Roll mode", h("select", { name: "mode" },
      h("option", { value: "normal" }, "Normal"),
      h("option", { value: "advantage" }, "Advantage"),
      h("option", { value: "disadvantage" }, "Disadvantage"))),
    h("label", null, "Chat visibility", h("select", { name: "audience" },
      h("option", { value: "everyone" }, "Everyone"),
      h("option", { value: "gm" }, "GM (you and the Sea Master)"),
      h("option", { value: "secret" }, "Secret (Sea Master only)"))));
}

export function SheetRollDialog({ roll, onClose, post, className }) {
  const h = React.createElement;
  const dialog = React.useRef(null);
  const submitting = React.useRef(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  React.useEffect(() => {
    const element = dialog.current;
    element.showModal();
    return () => element.close();
  }, []);

  async function submit(event) {
    event.preventDefault();
    if (submitting.current) return;
    const form = event.currentTarget.elements;
    const body = {
      check: roll.check, label: roll.label, modifier: form.modifier.valueAsNumber,
      mode: form.mode.value, audience: form.audience.value,
    };
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      await post("rolls", body);
      dialog.current?.close();
    } catch (problem) {
      setError(problem.message);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return h("dialog", {
    ref: dialog, className: className + " characterRollDialog", "aria-labelledby": "character-roll-title",
    onCancel: event => { if (submitting.current) event.preventDefault(); }, onClose,
  }, h("form", { onSubmit: submit },
    h("div", { className: "attackModalHeader" }, h("div", null,
      h("div", { className: "folioKicker" }, roll.check === "stat" ? "Stat Roll" : "Skill Roll"),
      h("h3", { className: "sectionTitle", id: "character-roll-title" }, roll.label))),
    h("fieldset", { className: "characterRollFields", disabled: busy },
      h("label", null, "Modifier for this roll",
        h("input", { type: "number", name: "modifier", min: -maxRollModifier, max: maxRollModifier,
          step: 1, required: true, defaultValue: roll.modifier })),
      h(SheetRollOptions)),
    h("p", { className: "characterRollError", role: "alert", hidden: !error }, error),
    h("div", { className: "attackModalFooter" },
      h("button", { type: "button", disabled: busy, onClick: () => dialog.current.close() }, "Cancel"),
      h("button", { type: "submit", disabled: busy }, busy ? "Rolling…" : "Roll"))));
}

export function SheetAttackDialog({
  weapon, initialBonus, onClose, post, className, availableEndurance, spendEndurance,
  control = React.createElement,
}) {
  const h = React.createElement;
  const dialog = React.useRef(null);
  const pending = React.useRef(false);
  const [bonus, setBonus] = React.useState(initialBonus);
  const [shot, setShot] = React.useState("body");
  const [overrideCost, setOverrideCost] = React.useState(false);
  const defaultCost = Number(weapon.enduranceCost) || 0;
  const [customCost, setCustomCost] = React.useState(defaultCost);
  const [warnedCost, setWarnedCost] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState("");
  const cost = overrideCost ? customCost : defaultCost;
  const shortOnEndurance = spendEndurance && cost > availableEndurance;
  const warn = shortOnEndurance && warnedCost === cost;
  const headshot = shot === "head";
  const modifier = Number(bonus) - (headshot ? headshotAttackPenalty : 0);
  const displayedBonus = modifier >= 0 ? `+${modifier}` : String(modifier);
  const { dice: damageDice = "", type: damageType = "" } = weapon.damage ?? {};
  const properties = Array.isArray(weapon.properties) ? weapon.properties.join(", ") : String(weapon.properties ?? "");

  React.useEffect(() => {
    const modal = dialog.current;
    modal.showModal();
    return () => modal.close();
  }, []);

  function close() {
    if (!pending.current) onClose();
  }

  async function submit(event) {
    event.preventDefault();
    if (pending.current) return;
    if (shortOnEndurance && event.nativeEvent.submitter?.value !== "confirm-without-endurance") {
      setError("");
      setWarnedCost(cost);
      return;
    }
    if (post) {
      const form = event.currentTarget.elements;
      pending.current = true;
      setBusy(true);
      setError("");
      try {
        await post("rolls", {
          check: "attack", label: weapon.name, modifier: form.attackBonus.valueAsNumber,
          mode: form.mode.value, audience: form.audience.value,
          attack: { shot, enduranceCost: cost, damageDice: String(damageDice ?? ""), damageType: String(damageType ?? ""), properties },
        });
      } catch (problem) {
        setError(problem.message);
        return;
      } finally {
        pending.current = false;
        setBusy(false);
      }
    }
    spendEndurance?.(cost);
    close();
  }

  return h("dialog", {
    ref: dialog, className: `${className} attackActionDialog`, "aria-labelledby": "attack-dialog-title",
    onCancel: event => { event.preventDefault(); close(); },
    onClick: event => {
      if (event.target !== event.currentTarget) return;
      const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect();
      if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) close();
    },
  }, h("form", { onSubmit: submit },
    h("fieldset", { className: "attackModalFields", disabled: busy },
      h("div", { className: "attackModalHeader" }, h("div", null,
        h("div", { className: "folioKicker" }, "Weapon Attack"),
        h("h3", { id: "attack-dialog-title", className: "sectionTitle", style: { fontSize: "26px" } }, weapon.name))),
      h("div", { className: "attackModalStats" },
        h("div", { className: "attackModalStatCard" },
          h("label", { htmlFor: post ? "attack-bonus" : undefined }, "Attack Bonus"),
          post && control("input", {
            id: "attack-bonus", name: "attackBonus", type: "number", required: true, step: 1,
            min: -maxRollModifier, max: maxRollModifier, value: bonus, onChange: event => setBonus(event.target.value),
          }),
          h("strong", null, post ? `Total ${displayedBonus}` : displayedBonus)),
        h("div", { className: "attackModalStatCard" },
          h("label", null, "Endurance Cost"),
          h("div", { className: "attackModalAdjuster" },
            overrideCost && control("button", {
              type: "button", className: "attackModalAdjustButton", "aria-label": "Lower Endurance cost",
              onClick: () => setCustomCost(prev => Math.max(0, prev - 1)),
            }, "↓"),
            h("strong", null, cost),
            overrideCost && control("button", {
              type: "button", className: "attackModalAdjustButton", "aria-label": "Raise Endurance cost",
              onClick: () => setCustomCost(prev => prev + 1),
            }, "↑"))),
        h("div", { className: "attackModalStatCard" },
          h("label", null, "Damage"),
          h("div", { className: "attackModalDamageValue" },
            h("strong", null, damageDice),
            headshot && h("span", { className: "attackModalDamageMultiplier" }, `x${headshotDamageMultiplier}`)),
          h("div", { className: "attackModalDamageType" }, damageType))),
      h("div", { className: "attackModalProperties" },
        h("span", { className: "attackModalSectionLabel" }, "Weapon Properties"),
        h("div", { className: "attackModalPropertiesValue" }, properties || "None")),
      h("label", { className: "attackModalChoice attackModalChoice--stacked" },
        control("input", { type: "checkbox", checked: overrideCost, onChange: event => setOverrideCost(event.target.checked) }),
        "Override Endurance Cost"),
      h("div", { className: "attackModalOptions" },
        h("span", { className: "attackModalSectionLabel" }, "Shot Target"),
        h("label", { className: "attackModalChoice" },
          control("input", { type: "radio", name: "attack-shot-type", checked: !headshot, onChange: () => setShot("body") }), "Body Shot"),
        h("label", { className: "attackModalChoice" },
          control("input", { type: "radio", name: "attack-shot-type", checked: headshot, onChange: () => setShot("head") }),
          `Headshot (-${headshotAttackPenalty} Attack)`)),
      post && h("div", { className: "characterRollFields" }, h(SheetRollOptions)),
      warn && h("p", { className: "combatEnduranceWarning", role: "alert" },
        `Not enough Endurance. This attack costs ${cost} and you can spend ${availableEndurance}. Confirm Anyway spends your remaining available Endurance.`),
      error && h("p", { role: "alert", className: "characterRollError" }, error),
      h("div", { className: "attackModalFooter" },
        h("button", { type: "button", onClick: close }, "Cancel"),
        control("button", { type: "submit" }, busy ? "Rolling…" : "Confirm"),
        warn && control("button", { type: "submit", value: "confirm-without-endurance" }, "Confirm Anyway")))));
}
