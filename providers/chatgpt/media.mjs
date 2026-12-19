import fs from 'node:fs/promises';
import path from 'node:path';

export async function getLastAssistantImages(page, options = {}) {
  return await page.runCompatibilityCapability(
    'image',
    async () => await collectImages(page, options),
    {
      anchorId: 'assistant-message',
      postcondition: (result) => Array.isArray(result) && result.length > 0
    }
  );
}

async function collectImages(page, { maxImages = 6 } = {}) {
  const assistantSel = JSON.stringify(page.selectors.assistantMessage);
  const out = await page.eval(`(async () => {
    const nodes = Array.from(document.querySelectorAll(${assistantSel}));
    const last = nodes[nodes.length - 1];
    const main = document.querySelector('main') || document.body;
    const visibleVisuals = (root) => {
      if (!root) return [];
      return Array.from(root.querySelectorAll('img, canvas'))
        .map((el) => ({ el, rect: el.getBoundingClientRect() }))
        .filter(({ el, rect }) => {
          const style = getComputedStyle(el);
          if (style.visibility === 'hidden' || style.display === 'none') return false;
          return rect.width >= 96 && rect.height >= 96;
        })
        .sort((a, b) => (b.rect.y - a.rect.y) || ((b.rect.width * b.rect.height) - (a.rect.width * a.rect.height)))
        .map(({ el }) => el);
    };
    let visuals = visibleVisuals(last);
    if (!visuals.length && main && main !== last) visuals = visibleVisuals(main);
    if (!visuals.length) return [];
    const imgs = visuals.filter((el) => el.tagName === 'IMG');
    const canvases = visuals.filter((el) => el.tagName === 'CANVAS');
    const results = [];
    for (const img of imgs.slice(0, ${maxImages})) {
      const src = img.currentSrc || img.src || '';
      const alt = img.alt || '';
      if (!src) continue;
      if (src.startsWith('blob:') || src.startsWith('https://') || src.startsWith('http://')) {
        try {
          const r = await fetch(src);
          const b = await r.blob();
          if (b.size > 15 * 1024 * 1024) { results.push({ src, alt }); continue; }
          const dataUrl = await new Promise((resolve, reject) => {
            const fr = new FileReader();
            fr.onerror = () => reject(new Error('file_reader_error'));
            fr.onload = () => resolve(String(fr.result || ''));
            fr.readAsDataURL(b);
          });
          results.push({ src, alt, dataUrl });
          continue;
        } catch {}
      }
      results.push({ src, alt });
    }

    for (let i = 0; i < canvases.length && results.length < ${maxImages}; i++) {
      const c = canvases[i];
      try {
        const dataUrl = c.toDataURL('image/png');
        if (dataUrl && dataUrl.startsWith('data:image/')) {
          results.push({ src: 'canvas:' + (i + 1), alt: 'canvas', dataUrl });
        }
      } catch {}
    }

    // Background-image urls (rare but possible)
    if (results.length < ${maxImages}) {
      const bgRoot = last || main;
      const bgEls = Array.from(bgRoot?.querySelectorAll('*') || []).filter(el => {
        const s = getComputedStyle(el);
        if (!s || !s.backgroundImage || !s.backgroundImage.includes('url(')) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 96 && r.height >= 96;
      }).slice(0, 50);
      for (const el of bgEls) {
        if (results.length >= ${maxImages}) break;
        const s = getComputedStyle(el).backgroundImage || '';
        const m = s.match(/url\\([\"']?([^\"')]+)[\"']?\\)/i);
        const src = m?.[1] || '';
        if (src && (src.startsWith('http://') || src.startsWith('https://'))) results.push({ src, alt: 'background-image' });
      }
    }
    return results;
  })()`);
  return Array.isArray(out) ? out : [];
}

async function downloadBytes(dataUrl, source, mime = null) {
  const embedded = typeof dataUrl === 'string' && dataUrl.match(/^data:([^;]+);base64,(.+)$/i);
  if (embedded) return { mime: mime || embedded[1], buf: Buffer.from(embedded[2], 'base64') };
  if (!source || !/^https?:\/\//i.test(source)) return null;
  const response = await fetch(source);
  if (!response.ok) return null;
  return {
    mime: mime || response.headers.get('content-type') || 'application/octet-stream',
    buf: Buffer.from(await response.arrayBuffer())
  };
}

export async function saveAssistantImages(collectedImages, outDir) {
  const imgs = [];
  const imageIndexBySource = new Map();
  for (const image of collectedImages) {
    const rawSource = String(image?.src || '').trim();
    let sourceKey = rawSource;
    if (/^https?:\/\//i.test(rawSource)) {
      try {
        const normalizedSource = new URL(rawSource);
        normalizedSource.hash = '';
        sourceKey = normalizedSource.href;
      } catch {}
    }
    if (!sourceKey || !imageIndexBySource.has(sourceKey)) {
      if (sourceKey) imageIndexBySource.set(sourceKey, imgs.length);
      imgs.push(image);
      continue;
    }

    const existingIndex = imageIndexBySource.get(sourceKey);
    const existing = imgs[existingIndex];
    const candidateHasAlt = !!String(image?.alt || '').trim();
    const existingHasAlt = !!String(existing?.alt || '').trim();
    if (candidateHasAlt && !existingHasAlt) {
      imgs[existingIndex] = {
        ...image,
        ...(image.dataUrl || !existing?.dataUrl ? {} : { dataUrl: existing.dataUrl })
      };
    } else if (!existing?.dataUrl && image?.dataUrl) {
      imgs[existingIndex] = { ...existing, dataUrl: image.dataUrl };
    }
  }
  await fs.mkdir(outDir, { recursive: true });
  const saved = [];

  for (let i = 0; i < imgs.length; i++) {
    const img = imgs[i];
    const download = await downloadBytes(img.dataUrl, img.src);
    if (!download) continue;
    const { mime, buf } = download;

    const ext =
      mime?.includes('png') ? 'png' : mime?.includes('jpeg') || mime?.includes('jpg') ? 'jpg' : mime?.includes('webp') ? 'webp' : 'bin';
    const name = `chatgpt-${Date.now()}-${String(i + 1).padStart(2, '0')}.${ext}`;
    const file = path.join(outDir, name);
    await fs.writeFile(file, buf);
    saved.push({ path: file, alt: img.alt || '', mime: mime || null, source: img.src || null });
  }

  return saved;
}

export async function getLastAssistantDownloads(page, options = {}) {
  return await page.runCompatibilityCapability(
    'file',
    async () => await collectDownloads(page, options),
    {
      anchorId: 'assistant-message',
      postcondition: (result) => Array.isArray(result) && result.length > 0,
      authoritativeTerminal: true
    }
  );
}

export async function collectDownloads(page, { maxFiles = 6 } = {}) {
  const assistantSel = JSON.stringify(page.selectors.assistantMessage);
  const out = await page.eval(`(async () => {
    const nodes = Array.from(document.querySelectorAll(${assistantSel}));
    const last = nodes[nodes.length - 1];
    if (!last) return [];
    const anchors = Array.from(last.querySelectorAll('a[href], a[download]'));
    const results = [];
    const seen = new Set();
    for (const a of anchors) {
      if (results.length >= ${maxFiles}) break;
      const href = String(a.href || a.getAttribute('href') || '').trim();
      const download = String(a.getAttribute('download') || '').trim();
      const text = String(a.textContent || '').trim();
      const title = String(a.getAttribute('title') || '').trim();
      const rawName = download || text || title || '';
      if (!href || seen.has(href)) continue;
      if (
        !/^blob:|^data:|^https?:/i.test(href) &&
        !/(download|export|attachment|file|csv|json|zip|pdf|doc|sheet|image)/i.test(rawName)
      ) {
        continue;
      }
      seen.add(href);
      const item = {
        href,
        name: rawName || null,
        label: text || null,
        title: title || null,
        testId: String(a.getAttribute('data-testid') || '').trim() || null,
        downloadAttr: !!download
      };
      if (/^blob:|^data:/i.test(href)) {
        try {
          const r = await fetch(href);
          const b = await r.blob();
          if (b.size <= 25 * 1024 * 1024) {
            const dataUrl = await new Promise((resolve, reject) => {
              const fr = new FileReader();
              fr.onerror = () => reject(new Error('file_reader_error'));
              fr.onload = () => resolve(String(fr.result || ''));
              fr.readAsDataURL(b);
            });
            item.dataUrl = dataUrl;
          }
          item.mime = b.type || null;
          item.size = b.size || null;
        } catch {}
      }
      results.push(item);
    }
    return results;
  })()`);
  return Array.isArray(out) ? out : [];
}

export async function saveDownloadItems({ items, outDir, linkMode = 'generic' } = {}) {
  const filtered = (Array.isArray(items) ? items : []).filter((item) => {
    if (String(linkMode || 'generic') !== 'export') return true;
    const hintText = [
      item?.name || '',
      item?.label || '',
      item?.title || '',
      item?.testId || ''
    ].join(' ').toLowerCase();
    if (item?.downloadAttr) return true;
    if (/^blob:|^data:/i.test(String(item?.href || ''))) return true;
    return /export|download|attachment|report/.test(hintText);
  });
  await fs.mkdir(outDir, { recursive: true });
  const saved = [];

  for (let i = 0; i < filtered.length; i++) {
    const item = filtered[i];
    const download = await downloadBytes(item.dataUrl, item.href, item.mime);
    if (!download) continue;
    const { mime, buf } = download;

    const nameHint = String(item.name || '').trim();
    const urlName = (() => {
      try {
        const u = new URL(String(item.href || ''));
        return path.basename(u.pathname || '');
      } catch {
        return '';
      }
    })();
    const extFromMime =
      mime?.includes('json') ? 'json' :
      mime?.includes('csv') ? 'csv' :
      mime?.includes('pdf') ? 'pdf' :
      mime?.includes('zip') ? 'zip' :
      mime?.includes('markdown') ? 'md' :
      mime?.includes('plain') ? 'txt' :
      mime?.includes('png') ? 'png' :
      mime?.includes('jpeg') || mime?.includes('jpg') ? 'jpg' :
      mime?.includes('webp') ? 'webp' :
      'bin';
    const baseName = (nameHint || urlName || `chatgpt-file-${Date.now()}-${String(i + 1).padStart(2, '0')}`).replace(/[\\/:*?"<>|]+/g, '-');
    const nameWithExt = path.extname(baseName) ? baseName : `${baseName}.${extFromMime}`;
    const parsed = path.parse(nameWithExt);
    let finalName = nameWithExt;
    for (let suffix = 1; suffix < 1000; suffix++) {
      try {
        await fs.access(path.join(outDir, finalName));
        finalName = `${parsed.name}-${suffix}${parsed.ext}`;
      } catch {
        break;
      }
    }
    const file = path.join(outDir, finalName);
    await fs.writeFile(file, buf);
    saved.push({ path: file, name: finalName, mime: mime || null, source: item.href || null });
  }

  return saved;
}
