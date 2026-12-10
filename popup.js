const form = document.getElementById('sendForm');
const webhookInput = document.getElementById('webhookUrl');
const saveBtn = document.getElementById('saveBtn');
const sendBtn = document.getElementById('sendBtn');
const status = document.getElementById('status');

function setStatus(message, tone = '') {
    status.textContent = message;
    status.dataset.tone = tone;
}

const savedWebhook = chrome.storage.local.get('discordWebhook').then(({ discordWebhook }) => {
    if (!webhookInput.value) webhookInput.value = discordWebhook || '';
}).catch(() => setStatus('Не удалось прочитать сохранённый вебхук.', 'error'));

async function storeWebhook() {
    await savedWebhook;
    const url = URL.canParse(webhookInput.value.trim()) && new URL(webhookInput.value.trim());
    if (!url || url.origin !== 'https://discord.com' || url.username || url.password ||
        !/^\/api\/webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)) {
        throw new Error('Вставьте полный адрес вебхука Discord.');
    }
    await chrome.storage.local.set({ discordWebhook: url.href });
    return url.href;
}

function getProductPage(value) {
    if (!value || !URL.canParse(value)) return null;

    const url = new URL(value);
    if (url.protocol !== 'https:') return null;

    const isHost = host => url.hostname === host || url.hostname.endsWith('.' + host);
    const wb = (isHost('wildberries.ru') || isHost('wb.ru')) &&
        url.pathname.match(/^\/catalog\/(\d+)\/detail\.aspx\/?$/i);
    const ozon = isHost('ozon.ru') && url.pathname.match(/^\/product\/(?:[^/]+-)?(\d+)\/?$/i);
    if (wb) return { market: 'Wildberries', id: wb[1], color: 0xa72191 };
    if (ozon) return { market: 'Ozon', id: ozon[1], color: 0x005bff };
    return null;
}

function buildPayload(page, product, url) {
    const embed = {
        author: { name: page.market },
        title: product.title.slice(0, 256).replace(/[\uD800-\uDBFF]$/, ''),
        url,
        color: page.color,
        fields: [
            { name: 'Цена', value: product.price ? '**' + product.price + '**' : 'Нет данных', inline: true },
            { name: 'Артикул', value: page.id, inline: true }
        ]
    };
    if (product.image) embed.image = { url: product.image };
    return { allowed_mentions: { parse: [] }, embeds: [embed] };
}

async function runAction(action) {
    saveBtn.disabled = sendBtn.disabled = true;
    try {
        await action();
    } catch (error) {
        setStatus(error.message || 'Не удалось выполнить действие.', 'error');
    } finally {
        saveBtn.disabled = sendBtn.disabled = false;
    }
}

saveBtn.addEventListener('click', () => runAction(async () => {
    await storeWebhook();
    setStatus('Вебхук сохранён.', 'success');
}));

form.addEventListener('submit', event => {
    event.preventDefault();
    runAction(async () => {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const page = getProductPage(tab?.url);
        if (!page) throw new Error('Откройте карточку товара на Wildberries или Ozon.');

        const webhookUrl = await storeWebhook();
        setStatus('Читаю карточку ' + page.market + '…');
        const [{ result: product }] = await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            func: extractProductData,
            args: [page, tab.url]
        });

        if (!product?.title) throw new Error('Название товара не найдено. Обновите карточку и попробуйте ещё раз.');

        setStatus('Отправляю в Discord…');
        const response = await chrome.runtime.sendMessage({
            action: 'sendToDiscord',
            webhookUrl,
            payload: buildPayload(page, product, tab.url)
        });
        if (!response?.success) throw new Error(response?.error || 'Нет ответа от Discord.');
        setStatus(product.price ? 'Товар отправлен в Discord.' : 'Товар отправлен. Цена не найдена.', 'success');
    });
});

async function extractProductData(page, originalUrl) {
    const expectedUrl = new URL(originalUrl);
    const wb = page.market === 'Wildberries';
    const normalize = value => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
    const meta = key => document.querySelector('meta[property="' + key + '"]')?.content;
    const matchesId = value => {
        if (typeof value !== 'string' || !URL.canParse(value, originalUrl)) return false;
        const url = new URL(value, originalUrl);
        const sameMarket = host => url.hostname === host || url.hostname.endsWith('.' + host);
        const match = wb
            ? (sameMarket('wildberries.ru') || sameMarket('wb.ru')) && url.pathname.match(/^\/catalog\/(\d+)\/detail\.aspx\/?$/i)
            : sameMarket('ozon.ru') && url.pathname.match(/^\/product\/(?:[^/]+-)?(\d+)\/?$/i);
        return match?.[1] === page.id;
    };

    function readStructuredProduct() {
        for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
            let data;
            try {
                data = JSON.parse(script.textContent);
            } catch {
                continue;
            }

            const objects = [data].flat();
            for (const item of objects.flatMap(node => [node, ...(Array.isArray(node?.['@graph']) ? node['@graph'] : [])])) {
                if (![item?.['@type']].flat().includes('Product')) continue;
                if ([item.url, item['@id'], item.mainEntityOfPage?.['@id']].some(matchesId) ||
                    (!item.url && String(item.sku ?? item.productID) === page.id)) return item;
            }
        }
        return null;
    }

    function productTitle(value) {
        const title = normalize(value);
        const ratingOnly = /^(?:[★☆⭐]\s*|рейтинг\s*[:—-]?\s*)?[0-5](?:[.,]\d+)?(?:\s*(?:\/\s*5|из\s+5))?(?=$|\s|[·•|()★☆⭐—–-])/i;
        const reviewHeading = /^(?:отзывы|оценки|рейтинг)(?:$|\s|[:(])|^[\d\s]+(?:отзыв\p{L}*|оцен\p{L}*)(?:$|\s)/iu;
        if (reviewHeading.test(title)) return '';
        const rating = title.match(ratingOnly);
        if (rating) {
            const suffix = title.slice(rating[0].length).replace(/^[\s·•|()★☆⭐—–-]+/u, '');
            if (!suffix || /^(?:[\d\s]+)?(?:отзыв|оцен)/i.test(suffix)) return '';
        }
        return title;
    }

    function readTitle(product, trustedMeta) {
        const structured = productTitle(product?.name);
        if (structured) return structured;

        const headings = wb
            ? '.product-page__header h1, h1.product-page__title'
            : '[data-widget="webProductHeading"] h1';
        function titleFromHeadings(selector) {
            for (const node of document.querySelectorAll(selector)) {
                if (node.closest('[data-widget*="review" i], [class*="review" i], [itemprop="aggregateRating"]')) continue;
                const title = productTitle(node.innerText);
                if (title) return title;
            }
            return '';
        }
        return titleFromHeadings(headings) ||
            (trustedMeta ? productTitle(meta('og:title')) : '') ||
            titleFromHeadings('main h1');
    }

    function parseVisiblePrice(value) {
        const match = normalize(value).match(/^(\d[\d ]*(?:[.,]\d{1,2})?)\s*(?:₽|руб\.?)$/i);
        return match ? formatPrice(match[1].replace(/ /g, '').replace(',', '.')) : '';
    }

    function formatPrice(value) {
        if (!/^\d+(?:\.\d{1,2})?$/.test(String(value)) || !Number.isFinite(Number(value)) || Number(value) <= 0) return '';
        return new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(Number(value)) + ' ₽';
    }

    function readOzonPrice() {
        const widget = document.querySelector('[data-widget="webPrice"]');
        if (!widget) return '';

        const prices = new Set();
        for (const node of widget.querySelectorAll('span')) {
            if (node.closest('del, s, strike, [hidden], [aria-hidden="true"]') || !node.getClientRects().length) continue;
            const style = getComputedStyle(node);
            if (style.visibility !== 'visible' || style.textDecorationLine.includes('line-through')) continue;

            const price = parseVisiblePrice(node.innerText);
            if (!price) continue;

            // Some Ozon layouts put the amount and its payment label in sibling elements.
            let paymentLabel = '';
            for (let row = node.parentElement; row && row !== widget; row = row.parentElement) {
                const text = normalize(row.innerText);
                const amounts = text.match(/\d[\d ]*(?:[.,]\d{1,2})?\s*₽/g) || [];
                if (amounts.length !== 1) break;
                if (/(?:карт|балл|банк)/i.test(text)) {
                    paymentLabel = text;
                    break;
                }
            }
            if (/без\s+(?:ozon\s+)?карт/i.test(paymentLabel)) return price;
            if (paymentLabel) continue;
            prices.add(price);
        }
        return prices.size === 1 ? [...prices][0] : '';
    }

    function readPrice(product) {
        if (wb) {
            for (const selector of [
                '.product-page .price-block__final-price, .product-page__price-block .price-block__final-price',
                '.product-page__price-block ins, .product-page [class*="priceBlock"] ins'
            ]) {
                for (const node of document.querySelectorAll(selector)) {
                    if (!node.getClientRects().length) continue;
                    const visiblePrice = parseVisiblePrice(node.innerText);
                    if (visiblePrice) return visiblePrice;
                }
            }
        } else {
            const visiblePrice = readOzonPrice();
            if (visiblePrice) return visiblePrice;
        }

        const offers = [product?.offers].flat();
        if (offers.length !== 1 || !offers[0] || offers[0].priceCurrency !== 'RUB') return '';
        return formatPrice(offers[0].price);
    }

    function readImage(product, trustedMeta) {
        const gallery = wb
            ? '.product-page__slider img, .product-page .swiper-slide-active img'
            : '[data-widget="webGallery"] img';
        const images = Array.from(document.querySelectorAll(gallery), img => img.currentSrc || img.src);
        const structuredImages = [product?.image].flat().map(img => typeof img === 'string' ? img : img?.url);

        for (const value of [...images, ...structuredImages, trustedMeta && meta('og:image')]) {
            if (!value || !URL.canParse(value, originalUrl)) continue;
            const url = new URL(value, originalUrl);
            if (url.protocol !== 'https:' || url.pathname.endsWith('.svg')) continue;
            if (wb && /(?:^|\.)(?:wbbasket\.ru|wb\.ru)$/.test(url.hostname)) {
                if (url.hostname.startsWith('static-basket') || !url.pathname.includes('/' + page.id + '/')) continue;
                url.pathname = url.pathname.replace(/\/(?:c246x328|tm|c516x688)\//, '/big/');
            }
            if (!wb) url.pathname = url.pathname.replace(/\/wc\d+\//, '/wc1000/');
            return url.href;
        }
        return '';
    }

    const deadline = Date.now() + 1800;
    let result;
    do {
        if (location.origin !== expectedUrl.origin || location.pathname !== expectedUrl.pathname) return null;
        const product = readStructuredProduct();
        const ogUrl = meta('og:url');
        const trustedMeta = ogUrl ? matchesId(ogUrl) : matchesId(document.querySelector('link[rel="canonical"]')?.href);
        result = {
            title: readTitle(product, trustedMeta),
            price: readPrice(product),
            image: readImage(product, trustedMeta)
        };
        if (result.title && result.price && result.image) break;
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, 150));
    } while (true);

    return result;
}
