# RNNoise model for the neural voice clean-up

`std.rnnn` is the model used by the «Reduce noise» dialog when its method is «Neural voice clean-up (RNNoise)». FFmpeg's
`arnndn` filter reads it. It is data only, and Kadro runs no code from it.

- **What it is:** the model originally bundled with Xiph's RNNoise (https://github.com/xiph/rnnoise), a small recurrent
  network for speech denoising by Jean-Marc Valin.
- **Where it was taken from:** https://github.com/richardpl/arnndn-models, file `std.rnnn`, branch master at commit
  0fda24c46d78f0207d820bb970fbe85c1971b39c (2020-12-04). That repository's README says that std.rnnn is the model
  originally bundled with RNNoise.
- **Size:** 302,903 bytes.
- **SHA-256:** `6b8943dc4a9b6b24425873992a44f29c0577503276456af46a8854774faeb294`
- **Licence:** BSD 3-Clause, the licence of Xiph RNNoise. `COPYING` is its text, from https://github.com/xiph/rnnoise
  (branch main at 70f1d256acd4b34a572f999a05c87bf00b67730d).

Both files must stay byte-exact; `.gitattributes` keeps git's line-ending handling away from them.
The installer copies this folder next to the program (`resources\rnnoise`), as it does with `mods`.
