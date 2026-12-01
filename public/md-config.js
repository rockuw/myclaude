// Shared marked setup for the chat and the /doc viewer (load right after marked).
marked.setOptions({ gfm: true, breaks: true });
// GFM single-tilde strikethrough mangles technical prose: the "~" in "~59×"
// pairs with the "~" in "444~468" and strikes everything between. Require ~~
// so approximations and ranges render literally; real ~~strikethrough~~ still works.
(function () {
  const origDel = marked.Tokenizer.prototype.del;
  marked.use({ tokenizer: {
    del(src, tokens, prevChar) {
      if (!src.startsWith('~~')) return; // undefined (not false): single ~ stays literal
      return origDel.call(this, src, tokens, prevChar);
    },
  }});
})();
