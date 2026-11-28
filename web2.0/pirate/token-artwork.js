(() => {
  const { createElement: h, useEffect, useState } = React;

  async function requestArtwork(path, options, imageName) {
    const response = await fetch(path, { credentials: "include", ...options });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.message || `Could not load or change ${imageName.toLowerCase()}.`);
    }
    return response;
  }

  window.PirateTokenArtwork = function TokenArtwork({
    path, canEdit, saveHint, asPanel, emptyMessage, imageName = asPanel ? "Character Image" : "Token Artwork",
  }) {
    const [image, setImage] = useState(null);
    const [preview, setPreview] = useState(null);
    const [message, setMessage] = useState("");
    const [busy, setBusy] = useState(false);
    const [loading, setLoading] = useState(Boolean(path));

    useEffect(() => {
      if (!path) return;
      const controller = new AbortController();
      const { signal } = controller;
      requestArtwork(path, { signal }, imageName).then(response => response.json()).then(data => {
        if (!signal.aborted) setImage(data.image);
      }).catch(error => {
        if (!signal.aborted) setMessage(error.message);
      }).finally(() => {
        if (!signal.aborted) setLoading(false);
      });
      return () => controller.abort();
    }, [path, imageName]);

    useEffect(() => {
      setPreview(null);
      if (!path || !image) return;
      const controller = new AbortController();
      const { signal } = controller;
      let url;
      requestArtwork(path + "/content", { signal }, imageName).then(response => response.blob()).then(blob => {
        if (!signal.aborted) {
          url = URL.createObjectURL(blob);
          setPreview(url);
        }
      }).catch(error => {
        if (!signal.aborted) setMessage(error.message);
      });
      return () => {
        controller.abort();
        if (url) URL.revokeObjectURL(url);
      };
    }, [path, image, imageName]);

    async function change(file) {
      setBusy(true);
      setMessage("");
      try {
        const options = file ? {
          method: "POST",
          headers: { "Content-Type": file.type || "application/octet-stream", "X-Compendium-Filename": encodeURIComponent(file.name) },
          body: file,
        } : { method: "DELETE" };
        const response = await requestArtwork(path, options, imageName);
        const { image } = await response.json();
        setImage(image);
        setMessage(`${imageName} ${file ? "saved" : "removed"}.`);
      } catch (error) {
        setMessage(error.message);
      } finally {
        setBusy(false);
      }
    }

    if (!canEdit && !preview) return emptyMessage ? h("p", { className: "sheet-token-artwork", role: "status" },
      message || (loading || image ? "Loading image…" : emptyMessage)) : null;
    const artwork = h("div", { className: "sheet-token-artwork" },
      preview && h("img", { src: preview, alt: `${imageName} preview` }),
      h("div", { className: "sheet-token-artwork-controls" },
        !path && saveHint,
        path && canEdit && h("label", null, !asPanel && `Upload ${imageName}`, h("input", {
          type: "file", accept: "image/png,image/jpeg,image/webp", disabled: loading || busy,
          "aria-label": asPanel ? `Upload ${imageName}` : undefined,
          onChange(event) {
            const input = event.currentTarget;
            const file = input.files[0];
            input.value = "";
            if (file) change(file);
          },
        })),
        path && canEdit && image && h("button", {
          type: "button", onClick: () => change(), disabled: busy,
        }, `Remove ${imageName}`),
        h("span", { role: "status" }, message),
      ),
    );
    return asPanel ? h("section", { className: "folioHero tokenArtworkPanel" },
      h("h3", { className: "sectionTitle" }, imageName), artwork) : artwork;
  };
})();
