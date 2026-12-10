chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action !== 'sendToDiscord') return;

    fetch(request.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request.payload)
    }).then(response => {
        if (response.ok) {
            sendResponse({ success: true });
            return;
        }

        const errors = {
            401: 'Discord отклонил вебхук. Проверьте адрес.',
            403: 'У вебхука больше нет доступа к каналу.',
            404: 'Discord не нашёл вебхук. Проверьте адрес.',
            429: 'Слишком много запросов. Повторите отправку чуть позже.'
        };
        sendResponse({
            success: false,
            error: errors[response.status] || 'Discord вернул ошибку HTTP ' + response.status + '.'
        });
    }).catch(() => {
        sendResponse({ success: false, error: 'Не удалось подключиться к Discord.' });
    });

    return true;
});
