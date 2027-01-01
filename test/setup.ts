// shortcut: Vitest up to 5.1.2 cannot read a Blob of jsdom 31.3+, so its `createObjectURL` throws
// (vitest-dev/vitest#12288). No test loads the URL. Remove this file with Vitest 5.2.
URL.createObjectURL = () => 'blob:test';
