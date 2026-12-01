const memberRoles = ["viewer", "traveler"];
const managedRoles = [...memberRoles, "admin", "writer"];

export function mountPirateSettings(container, account, request) {
  const button = container.querySelector(".pirate-settings");
  const dialog = container.querySelector("dialog");
  const status = dialog.querySelector(".pirate-role-status");
  const list = dialog.querySelector(".pirate-role-list");
  const owner = account.pirateRole === "owner";
  let busy = false;

  function roleField(patron) {
    const row = document.createElement("label");
    const identity = document.createElement("span");
    const email = document.createElement("small");
    identity.textContent = patron.username || "Unnamed user";
    email.textContent = patron.email;
    identity.append(email);

    const select = document.createElement("select");
    const roles = owner ? managedRoles : memberRoles;
    let current = patron.pirateRole;
    const editable = current !== "owner" && (owner || memberRoles.includes(current));
    const options = editable ? roles : [current];
    for (const role of options) {
      select.add(new Option(role[0].toUpperCase() + role.slice(1), role));
    }
    select.value = current;
    select.disabled = !editable;
    select.addEventListener("change", async () => {
      busy = true;
      list.inert = true;
      status.textContent = "Saving role…";
      try {
        const { patron: updated, message } = await request("set-role", { targetUserId: patron.id, role: select.value });
        current = updated.pirateRole;
        status.textContent = message;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        select.value = current;
        list.inert = false;
        busy = false;
      }
    });
    row.append(identity, select);
    return row;
  }

  button.addEventListener("click", async () => {
    dialog.showModal();
    if (busy) return;
    busy = true;
    list.replaceChildren();
    status.textContent = "Loading users…";
    try {
      const { patrons } = await request("list", {});
      list.replaceChildren(...patrons.map(roleField));
      status.textContent = "";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
    }
  });
  button.hidden = false;
}
