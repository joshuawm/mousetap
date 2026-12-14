#lang racket/base
;;; SPDX-License-Identifier: Apache-2.0
;;; Resident Racket debug daemon for LeetCode problems (syntax instrumentation + eval).
;;; Protocol: line-delimited JSON over stdin/stdout.
;;; Commands: start, continue, stepOver, stepInto, stepOut, eval, quit.
;;; Events:   ready, stopped, evalResult, exited, error.

(require racket/list
         racket/class
         racket/string
         racket/port
         racket/match
         racket/contract
         racket/set
         racket/math
         racket/vector
         racket/hash
         racket/function
         racket/format
         racket/sequence
         racket/dict
         racket/stream)

(define proto-in (current-input-port))
(define proto-out (current-output-port))

;;; --- Self-contained JSON codec (null represented as symbol 'null) ---

(define (json-encode v)
  (define out (open-output-string))
  (write-json v out)
  (get-output-string out))

(define (write-json v out)
  (cond
    [(eq? v 'null) (write-string "null" out)]
    [(eq? v #t) (write-string "true" out)]
    [(eq? v #f) (write-string "false" out)]
    [(exact-integer? v) (write-string (number->string v) out)]
    [(real? v)
     (let ([f (exact->inexact v)])
       (if (or (nan? f) (infinite? f))
           (write-json (number->string f) out)
           (write-string (number->string f) out)))]
    [(string? v) (write-json-string v out)]
    [(symbol? v) (write-json-string (symbol->string v) out)]
    [(list? v)
     (write-char #\[ out)
     (for ([item (in-list v)] [i (in-naturals)])
       (when (> i 0) (write-char #\, out))
       (write-json item out))
     (write-char #\] out)]
    [(vector? v)
     (write-json (vector->list v) out)]
    [(hash? v)
     (write-char #\{ out)
     (let ([first? #t])
       (for ([(k val) (in-hash v)])
         (if first? (set! first? #f) (write-char #\, out))
         (write-json-string (if (string? k) k (format "~a" k)) out)
         (write-char #\: out)
         (write-json val out)))
     (write-char #\} out)]
    [else (write-json-string (format "~s" v) out)]))

(define (write-json-string s out)
  (write-char #\" out)
  (for ([ch (in-string s)])
    (define code (char->integer ch))
    (case ch
      [(#\") (write-string "\\\"" out)]
      [(#\\) (write-string "\\\\" out)]
      [(#\newline) (write-string "\\n" out)]
      [(#\return) (write-string "\\r" out)]
      [(#\tab) (write-string "\\t" out)]
      [else
       (if (< code 32)
           (let ([hex (number->string code 16)])
             (write-string "\\u" out)
             (write-string (make-string (- 4 (string-length hex)) #\0) out)
             (write-string hex out))
           (write-char ch out))]))
  (write-char #\" out))

(define (json-decode str)
  (define in (open-input-string str))
  (define val (read-json-val in))
  (skip-ws in)
  (unless (eof-object? (peek-char in))
    (error 'json-decode "Trailing characters in JSON"))
  val)

(define (skip-ws in)
  (let loop ()
    (define ch (peek-char in))
    (when (and (char? ch) (char-whitespace? ch))
      (read-char in)
      (loop))))

(define (read-json-val in)
  (skip-ws in)
  (define ch (peek-char in))
  (when (eof-object? ch)
    (error 'json-decode "Unexpected EOF"))
  (case ch
    [(#\{) (read-json-obj in)]
    [(#\[) (read-json-arr in)]
    [(#\") (read-json-str in)]
    [(#\t) (expect-lit in "true" #t)]
    [(#\f) (expect-lit in "false" #f)]
    [(#\n) (expect-lit in "null" 'null)]
    [else (read-json-num in)]))

(define (expect-lit in lit val)
  (for ([expected (in-string lit)])
    (define got (read-char in))
    (unless (eqv? got expected)
      (error 'json-decode "Expected ~a" lit)))
  val)

(define (read-json-obj in)
  (read-char in) ; '{'
  (skip-ws in)
  (define ht (make-hash))
  (if (eqv? (peek-char in) #\})
      (begin (read-char in) ht)
      (let loop ()
        (skip-ws in)
        (unless (eqv? (peek-char in) #\")
          (error 'json-decode "Expected object key string"))
        (define k (read-json-str in))
        (skip-ws in)
        (unless (eqv? (read-char in) #\:)
          (error 'json-decode "Expected ':'"))
        (define v (read-json-val in))
        (hash-set! ht k v)
        (skip-ws in)
        (case (read-char in)
          [(#\,) (loop)]
          [(#\}) ht]
          [else (error 'json-decode "Expected ',' or '}' in object")]))))

(define (read-json-arr in)
  (read-char in) ; '['
  (skip-ws in)
  (if (eqv? (peek-char in) #\])
      (begin (read-char in) '())
      (let loop ([acc '()])
        (define v (read-json-val in))
        (skip-ws in)
        (case (read-char in)
          [(#\,) (loop (cons v acc))]
          [(#\]) (reverse (cons v acc))]
          [else (error 'json-decode "Expected ',' or ']' in array")]))))

(define (read-json-str in)
  (read-char in) ; '"'
  (define out (open-output-string))
  (let loop ()
    (define ch (read-char in))
    (when (eof-object? ch) (error 'json-decode "Unterminated string"))
    (case ch
      [(#\") (get-output-string out)]
      [(#\\)
       (define esc (read-char in))
       (case esc
         [(#\" #\\ #\/) (write-char esc out)]
         [(#\n) (write-char #\newline out)]
         [(#\r) (write-char #\return out)]
         [(#\t) (write-char #\tab out)]
         [(#\b) (write-char #\backspace out)]
         [(#\f) (write-char #\page out)]
         [(#\u)
          (define hex (read-string 4 in))
          (define cp (string->number hex 16))
          (write-char (integer->char cp) out)]
         [else (write-char esc out)])
       (loop)]
      [else
       (write-char ch out)
       (loop)])))

(define (read-json-num in)
  (define out (open-output-string))
  (define is-float? #f)
  (let loop ()
    (define ch (peek-char in))
    (when (and (char? ch)
               (or (char-numeric? ch)
                   (memv ch '(#\- #\+ #\. #\e #\E))))
      (when (memv ch '(#\. #\e #\E))
        (set! is-float? #t))
      (write-char (read-char in) out)
      (loop)))
  (define s (get-output-string out))
  (define n (string->number s))
  (unless n (error 'json-decode "Invalid number: ~a" s))
  (if is-float? (exact->inexact n) n))

(define (emit ht)
  (write-string (json-encode ht) proto-out)
  (newline proto-out)
  (flush-output proto-out))

;;; --- Debug Runtime State ---

(struct exn:lc-abort exn:fail () #:transparent)
(struct exn:lc-quit exn:fail () #:transparent)
(struct exn:lc-tle exn:fail () #:transparent)

(define dbg-bps (set))
(define dbg-mode 'run)
(define dbg-depth 0)
(define dbg-target-depth -1)
(define dbg-steps 0)
(define dbg-start-ms 0.0)
(define dbg-time-limit-ms
  (let ([env (getenv "LC_TIME_LIMIT")])
    (if env
        (let ([n (string->number env)])
          (if n (* n 1000.0) 15000.0))
        15000.0)))
(define dbg-out-port (open-output-string))
(define dbg-out-cursor 0)
(define dbg-user-ns #f)
(define dbg-last-line #f)
(define dbg-last-func "")
(define dbg-last-locals '())

(define (drain-stdout)
  (define full (get-output-string dbg-out-port))
  (define len (string-length full))
  (if (>= dbg-out-cursor len)
      ""
      (let ([delta (substring full dbg-out-cursor len)])
        (set! dbg-out-cursor len)
        (if (> (string-length delta) 65536)
            (substring delta 0 65536)
            delta))))

(define (lc-enter)
  (set! dbg-depth (+ dbg-depth 1)))

(define (lc-exit-fn)
  (when (> dbg-depth 0)
    (set! dbg-depth (- dbg-depth 1))))

(define (lc-step line func-name locals-alist)
  (set! dbg-last-line line)
  (set! dbg-last-func func-name)
  (set! dbg-last-locals locals-alist)
  (set! dbg-steps (+ dbg-steps 1))
  (when (and (= (bitwise-and dbg-steps 1023) 0)
             (> dbg-time-limit-ms 0.0)
             (> (- (current-inexact-monotonic-milliseconds) dbg-start-ms) dbg-time-limit-ms))
    (raise (exn:lc-tle "Time limit exceeded" (current-continuation-marks))))

  (define should-pause?
    (or (set-member? dbg-bps line)
        (eq? dbg-mode 'stepInto)
        (and (eq? dbg-mode 'stepOver) (<= dbg-depth dbg-target-depth))
        (and (eq? dbg-mode 'stepOut) (< dbg-depth dbg-target-depth))))

  (when should-pause?
    (define locals-ht (make-hash))
    (hash-clear! dbg-refs)
    (for ([kv (in-list locals-alist)])
      (define ksym (car kv))
      (define kstr (symbol->string ksym))
      (unless (string-prefix? kstr "_")
        (hash-set! locals-ht kstr (summarize-dval (cdr kv) 0 (hasheq)))))

    (emit (hasheq 'event "stopped"
                  'line line
                  'function func-name
                  'locals locals-ht
                  'stdout (drain-stdout)))

    (let pause-loop ()
      (define raw (read-line proto-in 'any))
      (when (eof-object? raw)
        (raise (exn:lc-quit "EOF" (current-continuation-marks))))
      (define trimmed (string-trim raw))
      (if (string=? trimmed "")
          (pause-loop)
          (let ([msg (with-handlers ([exn:fail? (lambda (e)
                                                  (emit (hasheq 'event "error" 'message (exn-message e)))
                                                  #f)])
                       (json-decode trimmed))])
            (if (not (hash? msg))
                (pause-loop)
                (let ([bps-raw (hash-ref msg "breakpoints" #f)])
                  (when (list? bps-raw)
                    (set! dbg-bps
                          (for/set ([b (in-list bps-raw)] #:when (number? b))
                            (inexact->exact (truncate b)))))
                  (case (hash-ref msg "cmd" "")
                    [("continue")
                     (set! dbg-mode 'run)
                     (set! dbg-target-depth -1)]
                    [("stepInto")
                     (set! dbg-mode 'stepInto)
                     (set! dbg-target-depth dbg-depth)]
                    [("stepOver")
                     (set! dbg-mode 'stepOver)
                     (set! dbg-target-depth dbg-depth)]
                    [("stepOut")
                     (set! dbg-mode 'stepOut)
                     (set! dbg-target-depth dbg-depth)]
                    [("expand")
                     (emit (expand-value msg))
                     (pause-loop)]
                    [("eval")
                     (define expr-str (string-trim (format "~a" (hash-ref msg "expr" ""))))
                     (emit (eval-expr expr-str locals-alist))
                     (pause-loop)]
                    [("stop" "quit")
                     (raise (exn:lc-abort "Aborted" (current-continuation-marks)))]
                    [else
                     (emit (hasheq 'event "error"
                                   'message (format "Unknown command while paused: ~a" (hash-ref msg "cmd" ""))))
                     (pause-loop)]))))))))

(define (eval-expr expr-str locals-alist)
  (if (string=? expr-str "")
      (hasheq 'event "evalResult" 'result 'null 'error "Empty expression")
      (with-handlers ([exn:fail? (lambda (e)
                                   (hasheq 'event "evalResult" 'result 'null 'error (exn-message e)))])
        (define expr-datum (read (open-input-string expr-str)))
        (when (eof-object? expr-datum)
          (error 'eval "Empty expression"))
        (define vars (map car locals-alist))
        (define vals (map cdr locals-alist))
        (define fn (eval `(lambda ,vars ,expr-datum) dbg-user-ns))
        (define res (apply fn vals))
        (hasheq 'event "evalResult" 'result (summarize-dval res 0 (hasheq))))))

;;; --- Generic Struct Inspection & Value Summarization ---

(define (struct-type-name v)
  (and (struct? v)
       (let-values ([(st _skipped) (struct-info v)])
         (and st
              (let-values ([(name _init _auto _acc _mut _imm _sup _skip) (struct-type-info st)])
                name)))))

(define (list-node-obj? v)
  (eq? (struct-type-name v) 'list-node))

(define (tree-node-obj? v)
  (eq? (struct-type-name v) 'tree-node))

(define (struct-fields v)
  (define vec (struct->vector v))
  (for/list ([i (in-range 1 (vector-length vec))])
    (vector-ref vec i)))

(define (serialize-list head [max-nodes 64])
  (define seen (make-hasheq))
  (let loop ([cur head] [n 0] [acc '()])
    (cond
      [(or (not cur) (eq? cur 'null) (>= n max-nodes))
       (reverse acc)]
      [(hash-has-key? seen cur)
       (reverse (cons "<cycle>" acc))]
      [(list-node-obj? cur)
       (hash-set! seen cur #t)
       (define fs (struct-fields cur))
       (define val (first fs))
       (define nxt (second fs))
       (loop nxt (+ n 1) (cons (summarize val 1 seen) acc))]
      [else (reverse acc)])))

(define (serialize-tree root [max-nodes 64])
  (if (or (not root) (eq? root 'null))
      '()
      (let ([seen (make-hasheq)])
        (define raw
          (let loop ([q (list root)] [cnt 0] [acc '()])
            (cond
              [(or (null? q) (>= cnt max-nodes))
               (reverse acc)]
              [else
               (define cur (car q))
               (define rest-q (cdr q))
               (cond
                 [(or (not cur) (eq? cur 'null))
                  (loop rest-q cnt (cons 'null acc))]
                 [(hash-has-key? seen cur)
                  (loop rest-q cnt (cons "<cycle>" acc))]
                 [(tree-node-obj? cur)
                  (hash-set! seen cur #t)
                  (define fs (struct-fields cur))
                  (define v (first fs))
                  (define l (second fs))
                  (define r (third fs))
                  (loop (append rest-q (list l r)) (+ cnt 1) (cons (summarize v 1 seen) acc))]
                 [else
                  (loop rest-q (+ cnt 1) (cons (summarize cur 1 seen) acc))])])))
        (reverse (dropf (reverse raw) (lambda (x) (eq? x 'null)))))))

(define dbg-refs (make-hash))
(define next-ref 0)

(define (expand-value msg)
  (define ref (hash-ref msg "ref" 0))
  (define reply (hasheq 'event "expandResult" 'reqId (hash-ref msg "reqId" 0) 'ref ref))
  (define saved (hash-ref dbg-refs ref #f))
  (if (not saved)
      (hash-set reply 'error "Invalid ref")
      (let* ([kind (car saved)] [values (cdr saved)]
             [start (min (length values) (max 0 (hash-ref msg "start" 0)))]
             [count (min (- (length values) start) 128 (max 1 (hash-ref msg "count" 32)))]
             [page (take (drop values start) count)]
             [show (lambda (item) (summarize-dval item 1 (hasheq)))]
             [mapping? (equal? kind "map")])
        (hash-set reply 'value
                  (hasheq 'k kind 'len (length values) (if mapping? 'entries 'items)
                          (if mapping?
                              (map (lambda (pair) (list (show (car pair)) (show (cdr pair)))) page)
                              (map show page)))))))

(define (summarize-dval v depth seen)
  (define preview (preview-dval v depth seen))
  (define data (or (hash-ref preview 'entries #f) (hash-ref preview 'items #f)))
  (if (and data (< (length data) (hash-ref preview 'len 0)))
      (let ([values (cond [(hash? v) (hash->list v)] [(vector? v) (vector->list v)]
                          [(list? v) v] [(pair? v) (list (car v) (cdr v))] [else (set->list v)])])
        (set! next-ref (add1 next-ref))
        (hash-set! dbg-refs next-ref (cons (hash-ref preview 'k) values))
        (hash-set preview 'ref next-ref))
      preview))

(define (preview-dval v depth seen)
  (cond
    [(or (eq? v 'null) (void? v)) (hasheq 'k "null")]
    [(boolean? v) (hasheq 'k "bool" 'v v)]
    [(exact-integer? v) (hasheq 'k "int" 'v (number->string v))]
    [(real? v)
     (define f (exact->inexact v))
     (cond
       [(nan? f) (hasheq 'k "float" 'v "NaN")]
       [(infinite? f) (hasheq 'k "float" 'v (if (> f 0) "Inf" "-Inf"))]
       [else (hasheq 'k "float" 'v f)])]
    [(char? v) (hasheq 'k "char" 'v (string v) 'code (char->integer v))]
    [(string? v)
     (if (> (string-length v) 256)
         (hasheq 'k "str" 'v (substring v 0 256) 'len (string-length v) 'trunc #t)
         (hasheq 'k "str" 'v v))]
    [(symbol? v) (hasheq 'k "raw" 't "symbol" 'text (format "'~a" v))]
    [(list-node-obj? v)
     (define fs (struct-fields v))
     (define nodes (map (lambda (x) (summarize-dval x 1 seen)) (serialize-list v 64)))
     (hasheq 'k "list" 'val (summarize-dval (first fs) (+ depth 1) seen) 'nodes nodes)]
    [(tree-node-obj? v)
     (define fs (struct-fields v))
     (define nodes (map (lambda (x) (if (eq? x 'null) 'null (summarize-dval x 1 seen))) (serialize-tree v 64)))
     (hasheq 'k "tree" 'val (summarize-dval (first fs) (+ depth 1) seen) 'nodes nodes)]
    [(hash-has-key? seen v) (hasheq 'k "raw" 'text "<cycle>")]
    [(list? v)
     (define len (length v))
     (define items
       (if (< depth 3)
           (let ([seen1 (hash-set seen v #t)])
             (map (lambda (x) (summarize-dval x (+ depth 1) seen1)) (if (> len 32) (take v 32) v)))
           '()))
     (hasheq 'k "seq" 't "list" 'len len 'items items)]
    [(pair? v)
     (hasheq 'k "seq" 'sub "tuple" 't "pair" 'len 2
             'items (if (< depth 3)
                        (list (summarize-dval (car v) (+ depth 1) seen)
                              (summarize-dval (cdr v) (+ depth 1) seen))
                        '()))]
    [(vector? v)
     (define lst (vector->list v))
     (define len (length lst))
     (define items
       (if (< depth 3)
           (let ([seen1 (hash-set seen v #t)])
             (map (lambda (x) (summarize-dval x (+ depth 1) seen1)) (if (> len 32) (take lst 32) lst)))
           '()))
     (hasheq 'k "seq" 't "vector" 'len len 'items items)]
    [(hash? v)
     (define len (hash-count v))
     (define entries
       (if (< depth 3)
           (let ([seen1 (hash-set seen v #t)] [acc '()] [n 0])
             (for ([(k val) (in-hash v)] #:break (>= n 32))
               (set! acc (cons (list (summarize-dval k (+ depth 1) seen1)
                                     (summarize-dval val (+ depth 1) seen1)) acc))
               (set! n (+ n 1)))
             (reverse acc))
           '()))
     (hasheq 'k "map" 't "hash" 'len len 'entries entries)]
    [(set? v)
     (define lst (set->list v))
     (define len (length lst))
     (define items
       (if (< depth 3)
           (let ([seen1 (hash-set seen v #t)])
             (map (lambda (x) (summarize-dval x (+ depth 1) seen1)) (if (> len 32) (take lst 32) lst)))
           '()))
     (hasheq 'k "set" 't "set" 'len len 'items items)]
    [else
     (define s (format "~s" v))
     (hasheq 'k "raw" 'text (if (> (string-length s) 160) (string-append (substring s 0 160) "...") s))]))

(define (summarize v depth seen)
  (cond
    [(eq? v 'null) 'null]
    [(void? v) 'null]
    [(boolean? v) v]
    [(exact-integer? v) v]
    [(real? v) (exact->inexact v)]
    [(string? v)
     (if (> (string-length v) 256)
         (string-append (substring v 0 256) "...")
         v)]
    [(symbol? v) (format "'~a" v)]
    [(list-node-obj? v)
     (define fs (struct-fields v))
     (hasheq '$type "ListNode"
             'val (summarize (first fs) (+ depth 1) seen)
             'list (serialize-list v 64))]
    [(tree-node-obj? v)
     (define fs (struct-fields v))
     (hasheq '$type "TreeNode"
             'val (summarize (first fs) (+ depth 1) seen)
             'tree (serialize-tree v 64))]
    [(>= depth 3)
     (define s (format "~s" v))
     (if (> (string-length s) 120)
         (string-append (substring s 0 120) "...")
         s)]
    [(hash-has-key? seen v) "<cycle>"]
    [(list? v)
     (define seen1 (hash-set seen v #t))
     (define head (if (> (length v) 32) (take v 32) v))
     (define items (map (lambda (x) (summarize x (+ depth 1) seen1)) head))
     (if (> (length v) 32) (append items (list "...")) items)]
    [(pair? v)
     (list (summarize (car v) (+ depth 1) seen)
           (summarize (cdr v) (+ depth 1) seen))]
    [(vector? v)
     (summarize (vector->list v) depth seen)]
    [(hash? v)
     (define seen1 (hash-set seen v #t))
     (define out (make-hash))
     (define n 0)
     (for ([(k val) (in-hash v)])
       (cond
         [(>= n 32)
          (hash-set! out "..." (format "(~a items)" (hash-count v)))
          (set! n (+ n 1))]
         [else
          (hash-set! out (format "~a" k) (summarize val (+ depth 1) seen1))
          (set! n (+ n 1))]))
     out]
    [(set? v)
     (summarize (set->list v) depth seen)]
    [else
     (define s (format "~s" v))
     (if (> (string-length s) 120)
         (string-append (substring s 0 120) "...")
         s)]))

;;; --- Syntax-Object AST Instrumentation ---

(define (stx-line stx)
  (and (syntax? stx) (syntax-line stx)))

(define (make-step-stx stx func-name env)
  (define line (or (stx-line stx) 0))
  (define pair-exprs
    (for/list ([v (in-list env)])
      `(cons ',v ,v)))
  (datum->syntax stx `(lc-step ,line ,func-name (list ,@pair-exprs)) stx))

(define (wrap-fn-body stx func-name body-stxs env)
  (define instr-body (instr-body-list body-stxs func-name env))
  (datum->syntax stx
                 `(begin
                    (lc-enter)
                    (with-handlers ([(lambda (_) #t)
                                     (lambda (e)
                                       (lc-exit-fn)
                                       (raise e))])
                      (call-with-values
                       (lambda () ,@instr-body)
                       (lambda vals
                         (lc-exit-fn)
                         (apply values vals)))))
                 stx))

(define (extract-formals-vars formals-stx)
  (define d (syntax->datum formals-stx))
  (let loop ([x d] [acc '()])
    (cond
      [(null? x) (reverse acc)]
      [(symbol? x) (reverse (cons x acc))]
      [(pair? x)
       (define head (car x))
       (define var
         (cond
           [(symbol? head) head]
           [(pair? head) (car head)]
           [else #f]))
       (loop (cdr x) (if var (cons var acc) acc))]
      [else (reverse acc)])))

(define (add-env env syms)
  (remove-duplicates (append env (filter (lambda (s) (and (symbol? s) (not (eq? s '_)))) syms))))

(define (extract-def-name stx)
  (define d (syntax->datum stx))
  (let loop ([x d])
    (if (pair? x) (loop (car x)) x)))

(define (skip-step-form? stx)
  (define d (syntax->datum stx))
  (and (pair? d)
       (memq (car d) '(struct define-struct require provide module module+ module*))))

(define (instr-top stx)
  (define d (syntax-e stx))
  (cond
    [(and (pair? d) (eq? (syntax-e (car d)) 'define))
     (define args (syntax->list stx))
     (cond
       [(and args (>= (length args) 3) (pair? (syntax-e (cadr args))))
        (define header (cadr args))
        (define fn-name (symbol->string (extract-def-name header)))
        (define formals (cdr (let loop ([h header])
                               (if (pair? (syntax-e (car (syntax->list h))))
                                   (loop (car (syntax->list h)))
                                   (syntax->list h)))))
        (define env (add-env '() (extract-formals-vars (datum->syntax header (map syntax->datum formals)))))
        (define body (cddr args))
        (datum->syntax stx (list 'define header (wrap-fn-body stx fn-name body env)) stx)]
       [(and args (= (length args) 3) (symbol? (syntax-e (cadr args))))
        (define var-sym (syntax-e (cadr args)))
        (define rhs (caddr args))
        (define parts (syntax->list rhs))
        (define (instrument-method form)
          (define fields (syntax->list form))
          (if (and fields (>= (length fields) 3)
                   (memq (syntax-e (car fields)) '(define/public define/private define/override))
                   (syntax->list (cadr fields)))
              (let* ([header (syntax->list (cadr fields))]
                     [name (symbol->string (syntax-e (car header)))]
                     [env (extract-formals-vars (datum->syntax form (map syntax->datum (cdr header))))])
                (datum->syntax form (list (car fields) (cadr fields) (wrap-fn-body form name (cddr fields) env)) form))
              form))
        (define value
          (if (and (pair? parts) (eq? (syntax-e (car parts)) 'class))
              (datum->syntax rhs (map instrument-method parts) rhs)
              (instr-expr rhs (symbol->string var-sym) '())))
        (datum->syntax stx (list 'define (cadr args) value) stx)]
       [else stx])]
    [(and (pair? d) (eq? (syntax-e (car d)) 'define/contract))
     (define args (syntax->list stx))
     (cond
       [(and args (>= (length args) 4) (pair? (syntax-e (cadr args))))
        (define header (cadr args))
        (define contract-stx (caddr args))
        (define fn-name (symbol->string (extract-def-name header)))
        (define formals (cdr (syntax->list header)))
        (define env (add-env '() (extract-formals-vars (datum->syntax header (map syntax->datum formals)))))
        (define body (cdddr args))
        (datum->syntax stx (list 'define/contract header contract-stx (wrap-fn-body stx fn-name body env)) stx)]
       [else stx])]
    [else stx]))

(define (instr-body-list stxs func-name env)
  (let loop ([rem stxs] [cur-env env] [acc '()])
    (if (null? rem)
        (reverse acc)
        (let* ([stx (car rem)]
               [d (syntax->datum stx)]
               [line (stx-line stx)]
               [is-def? (and (pair? d) (memq (car d) '(define define-values)))]
               [step-forms (if (and line (> line 0) (not (skip-step-form? stx)))
                               (list (make-step-stx stx func-name cur-env))
                               '())])
          (define-values (stx1 next-env)
            (cond
              [(and (pair? d) (eq? (car d) 'define))
               (define parts (syntax->list stx))
               (cond
                 [(and parts (>= (length parts) 3) (symbol? (syntax-e (cadr parts))))
                  (define vsym (syntax-e (cadr parts)))
                  (define rhs1 (instr-expr (caddr parts) func-name cur-env))
                  (values (datum->syntax stx (list 'define (cadr parts) rhs1) stx)
                          (add-env cur-env (list vsym)))]
                 [(and parts (>= (length parts) 3) (pair? (syntax-e (cadr parts))))
                  (define header (cadr parts))
                  (define inner-name (symbol->string (extract-def-name header)))
                  (define inner-vars (extract-formals-vars (datum->syntax header (cdr (syntax->datum header)))))
                  (define inner-env (add-env cur-env inner-vars))
                  (define inner-body (wrap-fn-body stx inner-name (cddr parts) inner-env))
                  (values (datum->syntax stx (list 'define header inner-body) stx)
                          (add-env cur-env (list (extract-def-name header))))]
                 [else (values stx cur-env)])]
              [(and (pair? d) (eq? (car d) 'define-values))
               (define parts (syntax->list stx))
               (if (and parts (= (length parts) 3))
                   (let ([vs (filter symbol? (syntax->datum (cadr parts)))]
                         [rhs1 (instr-expr (caddr parts) func-name cur-env)])
                     (values (datum->syntax stx (list 'define-values (cadr parts) rhs1) stx)
                             (add-env cur-env vs)))
                   (values stx cur-env))]
              [else
               (values (instr-expr stx func-name cur-env) cur-env)]))
          (loop (cdr rem) next-env (append (reverse (append step-forms (list stx1))) acc))))))

(define (instr-expr stx func-name env)
  (define parts (syntax->list stx))
  (if (not (and parts (pair? parts)))
      stx
      (let ([head (syntax-e (car parts))])
        (case head
          [(lambda λ)
           (if (>= (length parts) 3)
               (let* ([formals (cadr parts)]
                      [env1 (add-env env (extract-formals-vars formals))]
                      [body1 (instr-body-list (cddr parts) func-name env1)])
                 (datum->syntax stx `(,(car parts) ,formals ,@body1) stx))
               stx)]
          [(let)
           (cond
             [(and (>= (length parts) 4) (symbol? (syntax-e (cadr parts))))
              ;; Named let: (let loop ([x init] ...) body ...)
              (let* ([loop-sym (syntax-e (cadr parts))]
                     [binds (or (syntax->list (caddr parts)) '())]
                     [binds1 (for/list ([b (in-list binds)])
                               (define bp (syntax->list b))
                               (if (and bp (= (length bp) 2))
                                   (datum->syntax b (list (car bp) (instr-expr (cadr bp) func-name env)) b)
                                   b))]
                     [bvars (for/list ([b (in-list binds)]
                                       #:when (and (pair? (syntax->datum b)) (symbol? (car (syntax->datum b)))))
                              (car (syntax->datum b)))]
                     [env1 (add-env env (cons loop-sym bvars))]
                     [body1 (instr-body-list (cdddr parts) func-name env1)])
                (datum->syntax stx `(let ,(cadr parts) ,binds1 ,@body1) stx))]
             [(>= (length parts) 3)
              (let* ([binds (or (syntax->list (cadr parts)) '())]
                     [binds1 (for/list ([b (in-list binds)])
                               (define bp (syntax->list b))
                               (if (and bp (= (length bp) 2))
                                   (datum->syntax b (list (car bp) (instr-expr (cadr bp) func-name env)) b)
                                   b))]
                     [bvars (for/list ([b (in-list binds)]
                                       #:when (and (pair? (syntax->datum b)) (symbol? (car (syntax->datum b)))))
                              (car (syntax->datum b)))]
                     [env1 (add-env env bvars)]
                     [body1 (instr-body-list (cddr parts) func-name env1)])
                (datum->syntax stx `(let ,binds1 ,@body1) stx))]
             [else stx])]
          [(let*)
           (if (>= (length parts) 3)
               (let ([binds (or (syntax->list (cadr parts)) '())])
                 (let loop ([rem binds] [cur-env env] [acc '()])
                   (if (null? rem)
                       (let ([body1 (instr-body-list (cddr parts) func-name cur-env)])
                         (datum->syntax stx `(let* ,(reverse acc) ,@body1) stx))
                       (let* ([b (car rem)]
                              [bp (syntax->list b)])
                         (if (and bp (= (length bp) 2) (symbol? (syntax-e (car bp))))
                             (let ([rhs1 (instr-expr (cadr bp) func-name cur-env)]
                                   [vsym (syntax-e (car bp))])
                               (loop (cdr rem)
                                     (add-env cur-env (list vsym))
                                     (cons (datum->syntax b (list (car bp) rhs1) b) acc)))
                             (loop (cdr rem) cur-env (cons b acc)))))))
               stx)]
          [(letrec)
           (if (>= (length parts) 3)
               (let* ([binds (or (syntax->list (cadr parts)) '())]
                      [bvars (for/list ([b (in-list binds)]
                                        #:when (and (pair? (syntax->datum b)) (symbol? (car (syntax->datum b)))))
                               (car (syntax->datum b)))]
                      [env1 (add-env env bvars)]
                      [binds1 (for/list ([b (in-list binds)])
                                (define bp (syntax->list b))
                                (if (and bp (= (length bp) 2))
                                    (datum->syntax b (list (car bp) (instr-expr (cadr bp) func-name env1)) b)
                                    b))]
                      [body1 (instr-body-list (cddr parts) func-name env1)])
                 (datum->syntax stx `(letrec ,binds1 ,@body1) stx))
               stx)]
          [(if)
           (if (= (length parts) 4)
               (let ([t1 (instr-expr (cadr parts) func-name env)]
                     [th-list (instr-body-list (list (caddr parts)) func-name env)]
                     [el-list (instr-body-list (list (cadddr parts)) func-name env)])
                 (datum->syntax stx
                                `(if ,t1
                                     ,(if (= (length th-list) 1) (car th-list) `(begin ,@th-list))
                                     ,(if (= (length el-list) 1) (car el-list) `(begin ,@el-list)))
                                stx))
               stx)]
          [(when unless)
           (if (>= (length parts) 3)
               (let ([t1 (instr-expr (cadr parts) func-name env)]
                     [body1 (instr-body-list (cddr parts) func-name env)])
                 (datum->syntax stx `(,(car parts) ,t1 ,@body1) stx))
               stx)]
          [(begin)
           (let ([body1 (instr-body-list (cdr parts) func-name env)])
             (datum->syntax stx `(begin ,@body1) stx))]
          [(cond)
           (let ([clauses1
                  (for/list ([cl (in-list (cdr parts))])
                    (define cp (syntax->list cl))
                    (if (and cp (>= (length cp) 2))
                        (let ([test1 (if (eq? (syntax-e (car cp)) 'else)
                                         (car cp)
                                         (instr-expr (car cp) func-name env))]
                              [body1 (instr-body-list (cdr cp) func-name env)])
                          (datum->syntax cl `(,test1 ,@body1) cl))
                        cl))])
             (datum->syntax stx `(cond ,@clauses1) stx))]
          [(match)
           (if (>= (length parts) 3)
               (let* ([scr1 (instr-expr (cadr parts) func-name env)]
                      [clauses1
                       (for/list ([cl (in-list (cddr parts))])
                         (define cp (syntax->list cl))
                         (if (and cp (>= (length cp) 2))
                             (let* ([pat-vars (extract-pat-vars (syntax->datum (car cp)))]
                                    [env1 (add-env env pat-vars)]
                                    [body1 (instr-body-list (cdr cp) func-name env1)])
                               (datum->syntax cl `(,(car cp) ,@body1) cl))
                             cl))])
                 (datum->syntax stx `(match ,scr1 ,@clauses1) stx))
               stx)]
          [(set!)
           (if (= (length parts) 3)
               (datum->syntax stx `(set! ,(cadr parts) ,(instr-expr (caddr parts) func-name env)) stx)
               stx)]
          [(for for/list for/and for/or for/sum for/product for/first for/last)
           (if (>= (length parts) 3)
               (let* ([clauses (or (syntax->list (cadr parts)) '())]
                      [loop-vars (extract-for-vars clauses)]
                      [env1 (add-env env loop-vars)]
                      [body1 (instr-body-list (cddr parts) func-name env1)])
                 (datum->syntax stx `(,(car parts) ,(cadr parts) ,@body1) stx))
               stx)]
          [(for/fold)
           (if (>= (length parts) 4)
               (let* ([acc-clauses (or (syntax->list (cadr parts)) '())]
                      [acc-vars (for/list ([c (in-list acc-clauses)]
                                           #:when (and (pair? (syntax->datum c)) (symbol? (car (syntax->datum c)))))
                                  (car (syntax->datum c)))]
                      [iter-clauses (or (syntax->list (caddr parts)) '())]
                      [iter-vars (extract-for-vars iter-clauses)]
                      [env1 (add-env env (append acc-vars iter-vars))]
                      [body1 (instr-body-list (cdddr parts) func-name env1)])
                 (datum->syntax stx `(for/fold ,(cadr parts) ,(caddr parts) ,@body1) stx))
               stx)]
          [else stx]))))

(define (extract-for-vars clauses)
  (for/fold ([acc '()]) ([cl (in-list clauses)])
    (define d (syntax->datum cl))
    (cond
      [(and (pair? d) (symbol? (car d)))
       (cons (car d) acc)]
      [(and (pair? d) (list? (car d)))
       (append (filter symbol? (car d)) acc)]
      [else acc])))

(define (extract-pat-vars pat)
  (cond
    [(symbol? pat)
     (if (memq pat '(_ else quote quasiquote unquote list cons vector hash-table struct))
         '()
         (list pat))]
    [(pair? pat)
     (if (eq? (car pat) 'quote)
         '()
         (append (extract-pat-vars (car pat)) (extract-pat-vars (cdr pat))))]
    [else '()]))

;;; --- LeetCode Param / Return Helpers ---

(define (camel->kebab name)
  (define s1 (regexp-replace* #rx"([A-Z]+)([A-Z][a-z])" name "\\1-\\2"))
  (define s2 (regexp-replace* #rx"([a-z0-9])([A-Z])" s1 "\\1-\\2"))
  (string-downcase s2))

(define (resolve-ns-proc ns names)
  (for/or ([n (in-list names)])
    (define sym (string->symbol n))
    (define v
      (with-handlers ([exn:fail? (lambda (_) #f)])
        (eval sym ns)))
    (and (procedure? v) v)))

(define (deserialize-list val make-node)
  (if (or (not (list? val)) (null? val))
      #f
      (foldr (lambda (x nxt) (make-node x nxt)) #f val)))

(define (deserialize-tree val make-node set-left! set-right!)
  (if (or (not (list? val)) (null? val) (eq? (car val) 'null))
      #f
      (let* ([root (make-node (car val) #f #f)]
             [q (list root)]
             [rem (cdr val)])
        (let loop ([q q] [rem rem])
          (when (and (pair? q) (pair? rem))
            (define cur (car q))
            (define rest-q (cdr q))
            (define lval (car rem))
            (define rem1 (cdr rem))
            (define next-q
              (if (eq? lval 'null)
                  rest-q
                  (let ([ln (make-node lval #f #f)])
                    (set-left! cur ln)
                    (append rest-q (list ln)))))
            (if (pair? rem1)
                (let ([rval (car rem1)]
                      [rem2 (cdr rem1)])
                  (define next-q2
                    (if (eq? rval 'null)
                        next-q
                        (let ([rn (make-node rval #f #f)])
                          (set-right! cur rn)
                          (append next-q (list rn)))))
                  (loop next-q2 rem2))
                (loop next-q '()))))
        root)))

(define (lookup-ns-val ns sym)
  (with-handlers ([exn:fail? (lambda (_) #f)])
    (eval sym ns)))

(define (convert-param type-str val ns)
  (case type-str
    [("ListNode")
     (define ctor (lookup-ns-val ns 'list-node))
     (deserialize-list val ctor)]
    [("TreeNode")
     (define ctor (lookup-ns-val ns 'tree-node))
     (define set-l! (lookup-ns-val ns 'set-tree-node-left!))
     (define set-r! (lookup-ns-val ns 'set-tree-node-right!))
     (deserialize-tree val ctor set-l! set-r!)]
    [("list<ListNode>" "ListNode[]")
     (define ctor (lookup-ns-val ns 'list-node))
     (if (list? val)
         (map (lambda (x) (deserialize-list x ctor)) val)
         '())]
    [("character")
     (if (and (string? val) (> (string-length val) 0))
         (string-ref val 0)
         val)]
    [("character[]")
     (if (list? val)
         (map (lambda (x) (if (and (string? x) (> (string-length x) 0)) (string-ref x 0) x)) val)
         '())]
    [else val]))

(define (serialize-return ret-type val)
  (cond
    [(string=? ret-type "void") 'null]
    [(void? val) 'null]
    [(list-node-obj? val) (serialize-list val 64)]
    [(tree-node-obj? val) (serialize-tree val 64)]
    [(and (eq? val #f) (or (string=? ret-type "ListNode") (string=? ret-type "TreeNode"))) '()]
    [(string? val) val]
    [(list? val) (map (lambda (item) (serialize-return "" item)) val)]
    [(vector? val) (serialize-return "" (vector->list val))]
    [else (summarize val 0 (hasheq))]))

;;; --- Namespace Setup & Main Loop ---

(define daemon-ns (current-namespace))

(define (make-user-ns)
  (define ns (make-base-empty-namespace))
  (parameterize ([current-namespace ns])
    (namespace-attach-module daemon-ns 'racket/base)
    (namespace-require 'racket/base)
    (for ([mod (in-list '(racket/class racket/list racket/string racket/port racket/match
                          racket/contract racket/set racket/math racket/vector
                          racket/hash racket/function racket/format
                          racket/sequence racket/dict racket/stream))])
      (namespace-attach-module daemon-ns mod)
      (namespace-require mod)))
  (namespace-set-variable-value! 'lc-step lc-step #f ns)
  (namespace-set-variable-value! 'lc-enter lc-enter #f ns)
  (namespace-set-variable-value! 'lc-exit-fn lc-exit-fn #f ns)
  ns)

(define (forms-define-struct? stxs name-sym)
  (for/or ([stx (in-list stxs)])
    (define d (syntax->datum stx))
    (and (pair? d)
         (memq (car d) '(struct define-struct))
         (pair? (cdr d))
         (eq? (cadr d) name-sym))))

(define (run-design design ns)
  (define name (hash-ref design "className"))
  (define binding (string->symbol (string-append (camel->kebab name) "%")))
  (define cls (namespace-variable-value binding #t (lambda () (eval (string->symbol name) ns)) ns))
  (define instance #f)
  (for/list ([call (in-list (hash-ref design "calls"))])
    (define args
      (for/list ([param (in-list (hash-ref call "args"))])
        (convert-param (hash-ref param "type") (json-decode (hash-ref param "raw")) ns)))
    (cond
      [(hash-ref call "ctor")
       (set! instance (apply make-object cls args))
       'null]
      [else
       (define method (string->symbol (camel->kebab (hash-ref call "method"))))
       (serialize-return (hash-ref call "returns") (apply dynamic-send instance method args))])))

(define (handle-start msg)
  (define code (format "~a" (hash-ref msg "code" "")))
  (define test-case (format "~a" (hash-ref msg "testCase" "")))
  (define meta (let ([m (hash-ref msg "metaData" #f)]) (if (hash? m) m (hash))))
  (define bps-raw (hash-ref msg "breakpoints" '()))
  (set! dbg-bps
        (if (list? bps-raw)
            (for/set ([b (in-list bps-raw)] #:when (number? b))
              (inexact->exact (truncate b)))
            (set)))

  (define read-res
    (with-handlers ([exn:fail? (lambda (e) (cons 'err (exn-message e)))])
      (define in (open-input-string code))
      (port-count-lines! in)
      (define stxs
        (let loop ([acc '()])
          (define stx (read-syntax "solution.rkt" in))
          (if (eof-object? stx)
              (reverse acc)
              (loop (cons stx acc)))))
      (cons 'ok stxs)))

  (cond
    [(eq? (car read-res) 'err)
     (emit (hasheq 'event "exited" 'returnValue 'null 'stdout "" 'error (cdr read-res)))
     #f]
    [else
     (define stxs (cdr read-res))
     (define user-ns (make-user-ns))
     (set! dbg-user-ns user-ns)

     (define has-list-node? (forms-define-struct? stxs 'list-node))
     (define has-tree-node? (forms-define-struct? stxs 'tree-node))

     (define eval-res
       (with-handlers ([exn:fail? (lambda (e) (cons 'err (exn-message e)))])
         (parameterize ([current-namespace user-ns])
           (unless has-list-node?
             (eval '(struct list-node (val next) #:mutable #:transparent) user-ns))
           (unless has-tree-node?
             (eval '(struct tree-node (val left right) #:mutable #:transparent) user-ns))
           (for ([stx (in-list stxs)])
             (define instr (instr-top stx))
             (eval (namespace-syntax-introduce instr) user-ns)))
         (cons 'ok #t)))

     (cond
       [(eq? (car eval-res) 'err)
        (emit (hasheq 'event "exited" 'returnValue 'null 'stdout "" 'error (cdr eval-res)))
        #f]
       [else
        (define fn-name (format "~a" (hash-ref meta "name" "")))
        (define kebab-name (camel->kebab fn-name))
        (define design (hash-ref meta "design" #f))
        (define target-proc (if design (lambda () (run-design design user-ns))
                                (resolve-ns-proc user-ns (list kebab-name fn-name))))
        (if (not target-proc)
            (begin
              (emit (hasheq 'event "exited"
                            'returnValue 'null
                            'stdout ""
                            'error (format "Function '~a' (or '~a') not found" kebab-name fn-name)))
              #f)
            (let* ([param-defs (let ([p (hash-ref meta "params" '())]) (if (list? p) p '()))]
                   [raw-lines (filter (lambda (l) (not (string=? l "")))
                                      (map string-trim (string-split test-case "\n")))]
                   [args-res
                    (with-handlers ([exn:fail? (lambda (e) (cons 'err (exn-message e)))])
                      (define args
                        (for/list ([pdef (in-list param-defs)] [idx (in-naturals)])
                          (define tstr (if (hash? pdef) (format "~a" (hash-ref pdef "type" "")) ""))
                          (define rline (if (< idx (length raw-lines)) (list-ref raw-lines idx) "null"))
                          (define jval (json-decode rline))
                          (convert-param tstr jval user-ns)))
                      (cons 'ok args))])
              (if (eq? (car args-res) 'err)
                  (begin
                    (emit (hasheq 'event "exited" 'returnValue 'null 'stdout "" 'error (cdr args-res)))
                    #f)
                  (let ([ret-type
                          (let ([rm (hash-ref meta "return" #f)])
                            (if (hash? rm) (format "~a" (hash-ref rm "type" "")) ""))]
                        [ret-val 'null]
                        [err-str 'null]
                        [aborted? #f]
                        [quit-daemon? #f])
                    (set! dbg-mode 'run)
                    (set! dbg-depth 0)
                    (set! dbg-target-depth -1)
                    (set! dbg-steps 0)
                    (set! dbg-start-ms (current-inexact-monotonic-milliseconds))
                    (set! dbg-out-port (open-output-string))
                    (set! dbg-out-cursor 0)
                    (set! dbg-last-line #f)
                    (set! dbg-last-func "")
                    (set! dbg-last-locals '())
                    (define crash-line #f)
                    (define crash-func "")
                    (define crash-locals #f)

                    (with-handlers
                        ([exn:lc-abort? (lambda (_) (set! aborted? #t))]
                         [exn:lc-quit? (lambda (_) (set! aborted? #t) (set! quit-daemon? #t))]
                         [exn:lc-tle? (lambda (_) (set! err-str "Time limit exceeded"))]
                         [exn:fail? (lambda (e)
                                      (set! err-str (exn-message e))
                                      (when dbg-last-line
                                        (set! crash-line dbg-last-line)
                                        (set! crash-func dbg-last-func)
                                        (define locals-ht (make-hash))
                                        (hash-clear! dbg-refs)
                                        (for ([kv (in-list dbg-last-locals)])
                                          (define ksym (car kv))
                                          (define kstr (symbol->string ksym))
                                          (unless (string-prefix? kstr "_")
                                            (hash-set! locals-ht kstr (summarize-dval (cdr kv) 0 (hasheq)))))
                                        (set! crash-locals locals-ht)))])
                      (parameterize ([current-output-port dbg-out-port]
                                     [current-namespace user-ns])
                        (define raw-res (apply target-proc (cdr args-res)))
                        (set! ret-val (if design raw-res (serialize-return ret-type raw-res)))))
                    (hash-clear! dbg-refs)

                    (cond
                      [quit-daemon? #t]
                      [aborted? (emit (hasheq 'event "cancelled")) #f]
                      [else
                       (define ev (make-hasheq
                                   (list (cons 'event "exited")
                                         (cons 'returnValue ret-val)
                                         (cons 'stdout (drain-stdout))
                                         (cons 'error err-str))))
                       (when (and crash-line (not (eq? err-str 'null)))
                         (hash-set! ev 'line crash-line)
                         (unless (string=? crash-func "")
                           (hash-set! ev 'function crash-func))
                         (when crash-locals
                           (hash-set! ev 'locals crash-locals)))
                       (emit ev)
                       #f])))))])]))

(emit (hasheq 'event "ready"))

(let main-loop ()
  (define line (read-line proto-in 'any))
  (unless (eof-object? line)
    (define trimmed (string-trim line))
    (if (string=? trimmed "")
        (main-loop)
        (let ([msg (with-handlers ([exn:fail? (lambda (e)
                                                (emit (hasheq 'event "error" 'message (exn-message e)))
                                                #f)])
                     (json-decode trimmed))])
          (cond
            [(not msg) (main-loop)]
            [(not (hash? msg))
             (emit (hasheq 'event "error" 'message "Expected JSON object"))
             (main-loop)]
            [else
             (case (hash-ref msg "cmd" "")
               [("quit") (void)]
               [("start")
                (unless (handle-start msg)
                  (main-loop))]
               [else
                (emit (hasheq 'event "error"
                              'message (format "Unknown command: ~a" (hash-ref msg "cmd" ""))))
                (main-loop)])])))))
