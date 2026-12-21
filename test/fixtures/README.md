Committed single-page scanned-PDF fixtures for the e2e suite.

Both files contain exactly one page whose only content is one bilevel
image XObject rendering the text "PAN ABCDE1234F" (1100x420 at 2 device
pixels per PDF point, white background) — the same layout as the
inline-built FlateDecode fixture in test/e2e/extension.e2e.mjs. There are
no text operators, so the OCR path is the only way to read them.

They exist because CCITTFaxDecode and JBIG2Decode need a trusted T.6
encoder (libtiff via Pillow) that CI cannot depend on:

  scan-ccitt.pdf  /Filter /CCITTFaxDecode, DecodeParms K=-1 BlackIs1 true
  scan-jbig2.pdf  /Filter /JBIG2Decode, hand-built embedded stream
                  (page-info segment + immediate generic region, MMR=1),
                  /Decode [1 0] — JBIG2 MMR emits 1 bits as white, so the
                  mask polarity is inverted on purpose

Both are ~1 KB; regenerate by rendering the text on a 1100x420 canvas,
thresholding to 1 bit, G4-encoding with Pillow (`im.save(...,
compression='group4')`), then wrapping the strip as above and verifying
the dark-pixel fraction is ~0.2% against pdf.js.
