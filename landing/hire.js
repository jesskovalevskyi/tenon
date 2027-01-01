// hire.tenon.page request form: inline validation + submit states (Mira's design
// note 2027-01-01). Server-side POST /api/contact validates again and forwards to
// the lead sink; a failed send never shows a fake success.
(function () {
  'use strict';
  var form = document.getElementById('hire-form');
  if (!form) return;
  var btn = document.getElementById('submit-btn');
  var err = document.getElementById('form-error');
  var confirmEl = document.getElementById('confirm');
  var messages = {
    name: 'Enter your name.',
    email: 'Enter your work email.',
    emailFormat: 'Enter a valid work email.',
    company: 'Enter your company.',
    work: 'Tell us what you want the crew to do.',
    workShort: 'Use at least 10 characters.',
    roles: 'Choose at least one role.',
    timeline: 'Choose a timeline.',
    budget: 'Choose a budget range.',
    consent: 'Tick the box so we can reply.',
  };
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  function setError(id, msg) {
    var f = document.getElementById(id);
    var e = document.getElementById(id + '-error');
    if (!f || !e) return;
    if (msg) {
      f.setAttribute('aria-invalid', 'true');
      e.textContent = msg;
      e.hidden = false;
    } else {
      f.removeAttribute('aria-invalid');
      e.textContent = '';
      e.hidden = true;
    }
  }

  function val(id) {
    var f = document.getElementById(id);
    return f ? String(f.value || '').trim() : '';
  }

  function validate() {
    var first = null;
    function bad(id, msg) {
      setError(id, msg);
      if (!first) first = document.getElementById(id);
    }
    ['name', 'email', 'company', 'work', 'timeline', 'budget', 'consent'].forEach(function (id) {
      setError(id, '');
    });
    document.getElementById('roles-error').hidden = true;
    if (!val('name')) bad('name', messages.name);
    if (!val('email')) bad('email', messages.email);
    else if (!EMAIL_RE.test(val('email'))) bad('email', messages.emailFormat);
    if (!val('company')) bad('company', messages.company);
    if (!val('work')) bad('work', messages.work);
    else if (val('work').length < 10) bad('work', messages.workShort);
    if (!form.querySelector('input[name="roles"]:checked')) {
      var re = document.getElementById('roles-error');
      re.textContent = messages.roles;
      re.hidden = false;
      if (!first) first = form.querySelector('input[name="roles"]');
    }
    if (!val('timeline')) bad('timeline', messages.timeline);
    if (!val('budget')) bad('budget', messages.budget);
    if (!document.getElementById('consent').checked) bad('consent', messages.consent);
    return first;
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    err.hidden = true;
    var first = validate();
    if (first) {
      first.focus();
      return;
    }
    var roles = [];
    var boxes = form.querySelectorAll('input[name="roles"]:checked');
    for (var i = 0; i < boxes.length; i += 1) roles.push(boxes[i].value);
    var payload = {
      name: val('name'),
      email: val('email'),
      company: val('company'),
      role: val('role'),
      work: val('work'),
      roles: roles,
      timeline: val('timeline'),
      budget: val('budget'),
      notes: val('notes'),
      consent: true,
      website: val('website'),
    };
    btn.disabled = true;
    btn.textContent = 'Sending…';
    form.setAttribute('aria-busy', 'true');
    fetch('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (res) {
      if (!res.ok) throw new Error('send failed');
      return res.json();
    }).then(function () {
      form.setAttribute('aria-busy', 'false');
      btn.disabled = false;
      btn.textContent = 'Send request';
      form.hidden = true;
      form.reset();
      confirmEl.hidden = false;
      confirmEl.focus();
    }).catch(function () {
      form.setAttribute('aria-busy', 'false');
      btn.disabled = false;
      btn.textContent = 'Send request';
      err.hidden = false;
    });
  });
})();
