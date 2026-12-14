// ==UserScript==
// @name         TM Inject Self Test
// @namespace    local.test
// @version      1.0
// @match        *://winna.com/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==
window.__tmTestInject = (window.__tmTestInject || 0) + 1;