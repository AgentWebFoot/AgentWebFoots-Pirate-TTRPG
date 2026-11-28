if (window.self === window.top) {
  const link = document.createElement("a");
  link.className = "pirate-bug-report";
  link.href = "https://forms.gle/EskXY1aTX7xHRGZX6";
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.title = "Report a bug";
  link.setAttribute("aria-label", "Report a bug (opens in a new tab)");
  link.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"
      stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <rect x="6" y="6" width="12" height="15" rx="6"/>
      <path d="m8 7-3-3m11 3 3-3M6 11H3m3 4H2m5 4-3 2m14-10h3m-3 4h4m-5 4 3 2M12 10v10M7 10h10"/>
    </svg>`;

  const toolbar = document.querySelector(".simulator");
  if (toolbar) toolbar.append(link);
  else {
    const header = document.createElement("header");
    header.className = "pirate-report-header";
    header.append(link);
    document.body.prepend(header);
  }
}
