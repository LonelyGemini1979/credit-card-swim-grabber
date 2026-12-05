async function phoneLogin(page, { phone, code }) {
  return page.evaluate(({ phone, code }) => {
    const validId = document.querySelector('#validId')?.value || '';
    if (!validId) return { error: 'no-validId' };
    return new Promise((resolve) => {
      $.post('/user/phoneLogin', { phone, code, validId }, function(res) {
        if (typeof res === 'object' && res && Number(res.status) >= 400) {
          resolve({ ok: false, redirectUrl: res, validId, msg: res.msg || '登录失败' });
          return;
        }
        if (typeof res === 'string' && res.includes('status')) {
          try {
            const parsed = JSON.parse(res);
            if (Number(parsed.status) >= 400) {
              resolve({ ok: false, redirectUrl: res, validId, msg: parsed.msg || '登录失败' });
              return;
            }
          } catch (_) {}
        }
        resolve({ ok: true, redirectUrl: res, validId });
      }).fail(function(xhr, status) {
        resolve({ error: status, validId });
      });
    });
  }, { phone, code }).catch(e => ({ error: String(e) }));
}

module.exports = { phoneLogin };
