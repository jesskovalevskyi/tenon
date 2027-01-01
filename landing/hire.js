// hire.tenon.page request form: inline validation + submit states.
// Server-side POST /api/contact validates again and forwards to the lead sink.
(function () {
  'use strict';
  var form = document.querySelector('[data-hire-form]');
  if (!form) return;
  var success = document.getElementById('hire-success');
  var banner = form.querySelector('[data-hire-error]');
  var submit = form.querySelector('button[type="submit"]');
  var submitLabel = submit ? submit.textContent : 'Send request';
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var SEND_ERROR = 'Could not send. Email viacheslav@kovalevskyi.com.';

  function fieldError(name, message) {
    var node = form.querySelector('[data-error-for="' + name + '"]');
    var input = form.querySelector('[name="' + name + '"]');
    if (node) {
      node.textContent = message || '';
      if (message) node.removeAttribute('hidden');
      else node.setAttribute('hidden', '');
    }
    if (input) {
      if (message) input.setAttribute('aria-invalid', 'true');
      else input.removeAttribute('aria-invalid');
    }
  }

  function showBanner(message) {
    if (!banner) return;
    banner.textContent = message || '';
    banner.hidden = !message;
  }

  function value(name) {
    var el = form.querySelector('[name="' + name + '"]');
    return el ? String(el.value || '').trim() : '';
  }

  function selectedRoles() {
    var boxes = form.querySelectorAll('input[name="roles"]:checked');
    var out = [];
    for (var i = 0; i < boxes.length; i += 1) out.push(boxes[i].value);
    return out;
  }

  function validate() {
    var first = null;
    var ok = true;
    function bad(name, message, el) {
      fieldError(name, message);
      ok = false;
      if (!first) first = el || form.querySelector('[name="' + name + '"]');
    }
    var name = value('name');
    if (!name || name.length > 100) bad('name', 'Enter your name.');
    else fieldError('name', '');
    var email = value('email');
    if (!email || email.length > 254 || !EMAIL_RE.test(email)) bad('email', 'Enter a work email.');
    else fieldError('email', '');
    var company = value('company');
    if (!company || company.length > 100) bad('company', 'Enter your company.');
    else fieldError('company', '');
    var work = value('work');
    if (work.length < 10 || work.length > 2000) bad('work', 'Tell us what you want the crew to do (at least 10 characters).');
    else fieldError('work', '');
    var roles = selectedRoles();
    if (!roles.length) bad('roles', 'Pick at least one role.', form.querySelector('input[name="roles"]'));
    else fieldError('roles', '');
    if (!value('timeline')) bad('timeline', 'Choose a timeline.');
    else fieldError('timeline', '');
    if (!value('budget')) bad('budget', 'Choose a budget range.');
    else fieldError('budget', '');
    var consent = form.querySelector('[name="consent"]');
    if (!consent || !consent.checked) bad('consent', 'Please agree to be contacted about this request.', consent);
    else fieldError('consent', '');
    if (first && first.focus) first.focus();
    return ok;
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    showBanner('');
    if (!validate()) return;
    var payload = {
      name: value('name'),
      email: value('email'),
      company: value('company'),
      role: value('role'),
      work: value('work'),
      roles: selectedRoles(),
      timeline: value('timeline'),
      budget: value('budget'),
      notes: value('notes'),
      consent: true,
      website: value('website'),
    };
    if (submit) {
      submit.disabled = true;
      submit.setAttribute('aria-busy', 'true');
      submit.textContent = 'Sending…';
    }
    fetch('/api/contact', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }).then(function (res) {
      if (!res.ok) throw new Error('send failed');
      return res.json();
    }).then(function () {
      form.hidden = true;
      if (success) {
        success.hidden = false;
        success.setAttribute('tabindex', '-1');
        success.focus();
      }
    }).catch(function () {
      if (submit) {
        submit.disabled = false;
        submit.removeAttribute('aria-busy');
        submit.textContent = submitLabel;
      }
      showBanner(SEND_ERROR);
    });
  });
})();
