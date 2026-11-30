// Sign-in. Everyone always has a uid: guests get a silent anonymous account, so database rules
// know who is who. Signing in with Google or e-mail upgrades that guest account when possible.
// user = { uid, anon, name, photo, email }  (name/photo/email empty for guests)
// Errors are thrown with .code like Firebase's ('auth/wrong-password', ...) so the UI can translate them.
const fail = code => Object.assign(new Error(code), { code });

async function firebaseAuth(net) {
  const F = await import(`https://www.gstatic.com/firebasejs/${net.V}/firebase-auth.js`);
  const auth = F.getAuth(net.app);
  const subs = new Set();
  let user = null, ready;
  const shape = u => u && { uid: u.uid, anon: u.isAnonymous, name: u.displayName || '', photo: u.photoURL || '', email: u.email || '' };
  const readyP = new Promise(r => { ready = r; });
  F.onAuthStateChanged(auth, async u => {
    if (!u) {   // no account: sign in silently as a guest. If guests are switched off, stay signed out (null).
      try { await F.signInAnonymously(auth); } catch (e) { console.error(e); user = null; ready(); subs.forEach(f => f(null)); }
      return;
    }
    user = shape(u); ready(); subs.forEach(f => f(user));
  });
  // After a guest account is upgraded, get a fresh ID token at once: the database rules read the sign-in
  // provider from the token, and the old one still says "anonymous" until it is refreshed.
  const refresh = async () => { try { await auth.currentUser?.getIdToken(true); } catch {} user = shape(auth.currentUser); subs.forEach(f => f(user)); return user; };
  return {
    mode: 'firebase',
    ready: () => readyP.then(() => user),
    get user() { return user; },
    onChange(f) { subs.add(f); f(user); return () => subs.delete(f); },
    async google() {
      const p = new F.GoogleAuthProvider(), cur = auth.currentUser;
      if (cur?.isAnonymous) {
        try { await F.linkWithPopup(cur, p); return refresh(); }
        catch (e) { if (e.code !== 'auth/credential-already-in-use') throw e; }   // this Google account already exists: just sign in to it
      }
      await F.signInWithPopup(auth, p); return refresh();
    },
    async signIn(email, pass) { await F.signInWithEmailAndPassword(auth, email, pass); return refresh(); },
    async signUp(name, email, pass) {
      const cur = auth.currentUser;
      if (cur?.isAnonymous) await F.linkWithCredential(cur, F.EmailAuthProvider.credential(email, pass));
      else await F.createUserWithEmailAndPassword(auth, email, pass);
      await F.updateProfile(auth.currentUser, { displayName: name });
      return refresh();
    },
    reset: email => F.sendPasswordResetEmail(auth, email),
    async signOut() { await F.signOut(auth); }   // onAuthStateChanged then signs in a fresh guest
  };
}

// Test mode stand-in: same API, accounts kept in this browser. Each tab is its own player (sessionStorage).
function localAuth() {
  const UK = 'agw-auth-users', SK = 'agw-auth-me';
  const users = () => { try { return JSON.parse(localStorage.getItem(UK)) || {}; } catch { return {}; } };
  const saveUsers = u => { try { localStorage.setItem(UK, JSON.stringify(u)); } catch {} };
  const newId = p => p + Math.random().toString(36).slice(2, 12);
  let user;
  try { user = JSON.parse(sessionStorage.getItem(SK)); } catch {}
  if (!user) user = { uid: newId('a'), anon: true, name: '', photo: '', email: '' };
  const subs = new Set();
  const set = u => { user = u; try { sessionStorage.setItem(SK, JSON.stringify(u)); } catch {} subs.forEach(f => f(user)); return user; };
  set(user);
  const validEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
  return {
    mode: 'local',
    ready: async () => user,
    get user() { return user; },
    onChange(f) { subs.add(f); f(user); return () => subs.delete(f); },
    async google() {   // pretend Google account, keeps the uid like linking does
      return set({ ...user, anon: false, name: 'Google Tester', email: 'tester@gmail.com', photo: '' });
    },
    async signIn(email, pass) {
      if (!validEmail(email)) throw fail('auth/invalid-email');
      const u = users()[email.toLowerCase()];
      if (!u || u.pass !== pass) throw fail('auth/invalid-credential');
      return set({ uid: u.uid, anon: false, name: u.name, photo: '', email });
    },
    async signUp(name, email, pass) {
      if (!validEmail(email)) throw fail('auth/invalid-email');
      if ((pass || '').length < 6) throw fail('auth/weak-password');
      const all = users(), key = email.toLowerCase();
      if (all[key]) throw fail('auth/email-already-in-use');
      all[key] = { uid: user.anon ? user.uid : newId('u'), pass, name }; saveUsers(all);
      return set({ uid: all[key].uid, anon: false, name, photo: '', email });
    },
    async reset(email) { if (!validEmail(email)) throw fail('auth/invalid-email'); if (!users()[email.toLowerCase()]) throw fail('auth/user-not-found'); },
    async signOut() { set({ uid: newId('a'), anon: true, name: '', photo: '', email: '' }); }
  };
}

export async function createAuth(net) {
  if (net.mode === 'firebase') {
    try { return await firebaseAuth(net); } catch (e) { console.error('Auth failed to load', e); }
  }
  return localAuth();
}
