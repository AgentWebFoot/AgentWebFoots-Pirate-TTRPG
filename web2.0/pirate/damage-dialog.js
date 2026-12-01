import { damageTypeKey, damageTypes, resolveIncomingDamage } from "./character-files.js";

export const formatDamageReduction = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 0 }).format;
export const formatDamageAmount = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format;

export function createDamageDialog(parent) {
  const dialog = document.createElement("dialog");
  dialog.className = "damageModal";
  dialog.setAttribute("aria-labelledby", "take-damage-title");
  dialog.innerHTML = `
    <form>
      <fieldset class="damageModalFields">
        <div class="damageModalKicker">Combat Defense</div>
        <h2 id="take-damage-title">Take Damage</h2>
        <p class="damageModalTarget" hidden></p>
        <label class="damageModalField">Incoming Damage
          <input type="number" name="incoming" min="0" step="any" autofocus>
        </label>
        <label class="damageModalField">Damage Type
          <select name="damageType"></select>
        </label>
        <p class="damageModalReduction" hidden></p>
        <p class="damageModalBleed"></p>
        <div class="damageModalOptionGroup" role="group" aria-label="Defense">
          <button type="button" data-defense="dodge">Dodge</button>
          <button type="button" data-defense="brace">Brace</button>
          <button type="button" data-defense="parry">Parry</button>
        </div>
        <label class="damageModalToggle" hidden><input type="checkbox" name="useShield"> Use Shield</label>
        <label class="damageModalField" hidden>Parry Weapon
          <select name="parryWeapon"></select>
        </label>
        <label class="damageModalToggle"><input type="checkbox" name="headshot"> Headshot</label>
        <label class="damageModalToggle"><input type="checkbox" name="armorPiercing"> Armor Piercing</label>
        <div class="damageModalBreakdown"></div>
        <p class="damageModalWarning" role="status" hidden></p>
        <p class="damageModalWarning" role="alert" hidden></p>
        <div class="damageModalFooter">
          <div class="damageModalTotal" aria-live="polite"></div>
          <button type="button" name="cancel">Cancel</button>
          <button type="submit">Confirm</button>
        </div>
      </fieldset>
    </form>`;
  parent.append(dialog);

  const find = selector => dialog.querySelector(selector);
  const form = find("form");
  const fields = find("fieldset");
  const { incoming, damageType, parryWeapon, useShield, headshot, armorPiercing, cancel } = form.elements;
  const buttons = [...dialog.querySelectorAll("[data-defense]")];
  const targetLabel = find(".damageModalTarget");
  const reductionLabel = find(".damageModalReduction");
  const bleedLabel = find(".damageModalBleed");
  const breakdown = find(".damageModalBreakdown");
  const warning = find('[role="status"]');
  const error = find('[role="alert"]');
  const total = find(".damageModalTotal");
  const confirm = find('[type="submit"]');
  let session;
  let defense = "dodge";
  let busy = false;

  function refresh() {
    if (!session || busy) return;
    const target = session.getTarget();
    confirm.disabled = !target;
    if (!target) {
      error.textContent = "This target is no longer available.";
      error.hidden = false;
      return;
    }
    dialog.dataset.theme = target.darkMode ? "dark" : "light";
    targetLabel.textContent = target.label ?? "";
    targetLabel.hidden = !target.label;
    const { weapons, braceCost, bleed } = target;
    const names = weapons.map(weapon => weapon.name);
    if (!names.length) names.push("");
    if (names.length !== parryWeapon.options.length || names.some((name, index) => name !== parryWeapon.options[index].value)) {
      const selected = parryWeapon.value;
      parryWeapon.replaceChildren(...names.map(name => new Option(name || "No Equipped Weapons", name, false, name === selected)));
    }
    for (const button of buttons) button.setAttribute("aria-pressed", String(button.dataset.defense === defense));
    parryWeapon.closest("label").hidden = defense !== "parry";
    const bracing = defense === "brace";
    useShield.closest("label").hidden = !bracing || !target.shieldAvailable;
    const bracingWithShield = bracing && target.shieldAvailable && useShield.checked;
    const weapon = weapons.find(item => item.name === parryWeapon.value);
    const enduranceCost = bracingWithShield ? braceCost : defense === "parry" ? weapon?.cost ?? 0 : 0;
    const choices = {
      incomingDamage: Math.max(0, incoming.valueAsNumber || 0), damageType: damageType.value, defense,
      headshot: headshot.checked, armorPiercing: armorPiercing.checked,
      ...(bracing && { useShield: Boolean(bracingWithShield) }),
      ...(defense === "parry" && weapon && { parryWeapon: weapon.name }),
    };
    const result = resolveIncomingDamage({
      ...target.resources, incoming: choices.incomingDamage, toughness: target.toughnessFor(choices.damageType, bracingWithShield),
      headshot: choices.headshot, armorPiercing: choices.armorPiercing, defense, bleed, enduranceCost,
    });
    reductionLabel.hidden = defense !== "brace";
    reductionLabel.textContent = `Damage Reduction: ${formatDamageReduction(result.reduction)}`;
    bleedLabel.textContent = bleed > 0 ? `Bleed adds +${bleed} bleeding damage from active stacks.` : "No bleed bonus damage.";
    breakdown.replaceChildren(...[
      ["Endurance lost", result.enduranceLost], ["Health lost", result.healthLost],
      ["Bleed damage", bleed], ["Headshot damage", choices.headshot ? result.attackDamage : 0],
    ].filter(([, amount]) => amount > 0).map(([label, amount]) => {
      const line = document.createElement("span");
      line.textContent = `${label}: ${formatDamageAmount(amount)}`;
      return line;
    }));
    const missingParryWeapon = defense === "parry" && !weapon;
    warning.hidden = !missingParryWeapon && enduranceCost <= result.availableEndurance;
    warning.textContent = missingParryWeapon
      ? "Choose an equipped weapon to parry."
      : `Not enough Endurance to ${defense}. This defense costs ${enduranceCost} and you can spend ${formatDamageAmount(result.availableEndurance)}. The remaining cost will come out of Health.`;
    confirm.disabled = missingParryWeapon;
    confirm.textContent = !confirm.disabled && !warning.hidden ? "Confirm Anyway" : "Confirm";
    total.textContent = `Total Damage: ${formatDamageAmount(result.totalDamage)}`;
    return { choices, result };
  }

  for (const button of buttons) button.addEventListener("click", () => {
    defense = button.dataset.defense;
    refresh();
  });
  form.addEventListener("input", refresh);
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => { if (busy) event.preventDefault(); });
  dialog.addEventListener("click", event => {
    if (busy || event.target !== dialog) return;
    const { left, right, top, bottom } = dialog.getBoundingClientRect();
    if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) dialog.close();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (busy) return;
    const preview = refresh();
    if (!preview || confirm.disabled) return;
    error.hidden = true;
    busy = fields.disabled = true;
    confirm.textContent = "Posting…";
    try {
      await session.onConfirm(preview.choices, preview.result);
      dialog.close();
    } catch (problem) {
      error.textContent = problem.message;
      error.hidden = false;
    } finally {
      busy = fields.disabled = false;
      if (dialog.open) refresh();
    }
  });

  return {
    open({ initial = {}, getTarget, onConfirm }) {
      if (dialog.open) return;
      session = { getTarget, onConfirm };
      const rolledType = initial.damageType || "Physical";
      const knownType = damageTypes.find(type => damageTypeKey(type) === damageTypeKey(rolledType));
      const options = knownType ? damageTypes : [...damageTypes, rolledType];
      damageType.replaceChildren(...options.map(type => new Option(type, type)));
      damageType.value = knownType ?? rolledType;
      parryWeapon.replaceChildren();
      incoming.value = initial.incomingDamage ?? 0;
      headshot.checked = Boolean(initial.headshot);
      armorPiercing.checked = false;
      useShield.checked = Boolean(getTarget()?.shieldByDefault);
      defense = "dodge";
      error.hidden = true;
      refresh();
      dialog.showModal();
    },
    refresh() { if (dialog.open) refresh(); },
    destroy() { dialog.close(); dialog.remove(); },
  };
}
