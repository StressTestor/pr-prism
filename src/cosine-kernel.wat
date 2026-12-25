;; Dot products of 6 rows with 4 columns, 24 pairs in one pass over the dimensions.
;;
;; Every pair has a running float64 sum of its own and repeats
;;     sum = sum + row[k] * column[k]      for k = 0, 1, 2, ...
;; which is the loop in cosineSimilarity (similarity.ts), so it ends on the same bits. Keep it that way: a pair split
;; over several partial sums adds in another order and rounds differently.
;;
;; relaxed_madd rounds once (fused) or twice (multiply, then add), whichever the CPU has. Both give the same bits here:
;; rows and columns hold float32 values, a product of two has at most 48 significant bits, and float64 holds 53. The
;; product is exact, so only the addition ever rounds.
;;
;; 12 sums, 2 registers of columns and 1 of rows are 15 vector registers, all that V8 can hand out on x64.
;;
;; The module imports nothing: it can read and write its own memory and do nothing else.
;;
;; src/cosine-kernel.ts holds the assembled bytes. After a change here run: node scripts/build-cosine-kernel.mjs
(module
  (memory (export "memory") 1)
  (func (export "dots")
    (param $rows i32)     ;; address of 6 float64 rows, interleaved: all 6 at k = 0, then all 6 at k = 1, ...
    (param $columns i32)  ;; address of 4 float32 columns, interleaved the same way
    (param $dims i32)     ;; number of dimensions, at least 1
    (param $out i32)      ;; address of the result for row 0: 4 float64, one per column
    (param $stride i32)   ;; bytes from one row's results to the next row's
    (local $c01 v128) (local $c23 v128)      ;; the columns at k, two per register
    (local $row v128)                        ;; one row at k, in both lanes
    (local $r0c01 v128) (local $r0c23 v128)  ;; the sums. Locals start at zero.
    (local $r1c01 v128) (local $r1c23 v128)
    (local $r2c01 v128) (local $r2c23 v128)
    (local $r3c01 v128) (local $r3c23 v128)
    (local $r4c01 v128) (local $r4c23 v128)
    (local $r5c01 v128) (local $r5c23 v128)

    (loop $next_k
      (local.set $c01 (f64x2.promote_low_f32x4 (v128.load64_zero (local.get $columns))))
      (local.set $c23 (f64x2.promote_low_f32x4 (v128.load64_zero offset=8 (local.get $columns))))

      (local.set $row (v128.load64_splat (local.get $rows)))
      (local.set $r0c01 (f64x2.relaxed_madd (local.get $row) (local.get $c01) (local.get $r0c01)))
      (local.set $r0c23 (f64x2.relaxed_madd (local.get $row) (local.get $c23) (local.get $r0c23)))

      (local.set $row (v128.load64_splat offset=8 (local.get $rows)))
      (local.set $r1c01 (f64x2.relaxed_madd (local.get $row) (local.get $c01) (local.get $r1c01)))
      (local.set $r1c23 (f64x2.relaxed_madd (local.get $row) (local.get $c23) (local.get $r1c23)))

      (local.set $row (v128.load64_splat offset=16 (local.get $rows)))
      (local.set $r2c01 (f64x2.relaxed_madd (local.get $row) (local.get $c01) (local.get $r2c01)))
      (local.set $r2c23 (f64x2.relaxed_madd (local.get $row) (local.get $c23) (local.get $r2c23)))

      (local.set $row (v128.load64_splat offset=24 (local.get $rows)))
      (local.set $r3c01 (f64x2.relaxed_madd (local.get $row) (local.get $c01) (local.get $r3c01)))
      (local.set $r3c23 (f64x2.relaxed_madd (local.get $row) (local.get $c23) (local.get $r3c23)))

      (local.set $row (v128.load64_splat offset=32 (local.get $rows)))
      (local.set $r4c01 (f64x2.relaxed_madd (local.get $row) (local.get $c01) (local.get $r4c01)))
      (local.set $r4c23 (f64x2.relaxed_madd (local.get $row) (local.get $c23) (local.get $r4c23)))

      (local.set $row (v128.load64_splat offset=40 (local.get $rows)))
      (local.set $r5c01 (f64x2.relaxed_madd (local.get $row) (local.get $c01) (local.get $r5c01)))
      (local.set $r5c23 (f64x2.relaxed_madd (local.get $row) (local.get $c23) (local.get $r5c23)))

      (local.set $rows (i32.add (local.get $rows) (i32.const 48)))
      (local.set $columns (i32.add (local.get $columns) (i32.const 16)))
      (br_if $next_k (local.tee $dims (i32.sub (local.get $dims) (i32.const 1)))))

    (v128.store (local.get $out) (local.get $r0c01))
    (v128.store offset=16 (local.get $out) (local.get $r0c23))
    (local.set $out (i32.add (local.get $out) (local.get $stride)))
    (v128.store (local.get $out) (local.get $r1c01))
    (v128.store offset=16 (local.get $out) (local.get $r1c23))
    (local.set $out (i32.add (local.get $out) (local.get $stride)))
    (v128.store (local.get $out) (local.get $r2c01))
    (v128.store offset=16 (local.get $out) (local.get $r2c23))
    (local.set $out (i32.add (local.get $out) (local.get $stride)))
    (v128.store (local.get $out) (local.get $r3c01))
    (v128.store offset=16 (local.get $out) (local.get $r3c23))
    (local.set $out (i32.add (local.get $out) (local.get $stride)))
    (v128.store (local.get $out) (local.get $r4c01))
    (v128.store offset=16 (local.get $out) (local.get $r4c23))
    (local.set $out (i32.add (local.get $out) (local.get $stride)))
    (v128.store (local.get $out) (local.get $r5c01))
    (v128.store offset=16 (local.get $out) (local.get $r5c23))))
