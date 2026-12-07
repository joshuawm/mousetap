/* Allocator shim replacing rustc's link-time generated one (rustc_codegen_ssa
 * create_allocator_shim) for a panic=abort sysroot.  ABI (Rust 1.83):
 *   __rust_alloc(size, align) -> ptr
 *   __rust_alloc_zeroed(size, align) -> ptr
 *   __rust_dealloc(ptr, size, align)
 *   __rust_realloc(ptr, old_size, align, new_size) -> ptr   (note order!)
 * Alignments above 8 need explicitly aligned storage (musl malloc gives 16,
 * but realloc cannot grow in place across an alignment guarantee we made).
 * Freestanding unit: musl libc provides the libc functions used here.
 */
typedef __SIZE_TYPE__ size_t;
typedef unsigned char uint8_t;

extern void *malloc(size_t);
extern void *calloc(size_t, size_t);
extern void *realloc(void *, size_t);
extern void *aligned_alloc(size_t, size_t);
extern void free(void *);
extern void *memcpy(void *, const void *, size_t);
extern void abort(void);

void *__rust_alloc(size_t size, size_t align) {
	(void)align;
	return malloc(size);
}

void __rust_dealloc(void *ptr, size_t size, size_t align) {
	(void)size;
	(void)align;
	free(ptr);
}

void *__rust_realloc(void *ptr, size_t old_size, size_t align, size_t new_size) {
	if (align > 8) {
		void *np = aligned_alloc(align, (new_size + align - 1) & ~(align - 1));
		if (!np) return 0;
		memcpy(np, ptr, old_size < new_size ? old_size : new_size);
		free(ptr);
		return np;
	}
	return realloc(ptr, new_size);
}

void *__rust_alloc_zeroed(size_t size, size_t align) {
	void *p = malloc(size);
	if (p) {
		/* memset via loop to stay freestanding-friendly */
		unsigned char *q = (unsigned char *)p;
		for (size_t i = 0; i < size; i++) q[i] = 0;
	}
	return p;
}

/* OOM handler: the sysroot is a panic=abort build; abort on OOM. */
void __rust_alloc_error_handler(size_t size, size_t align) {
	(void)size;
	(void)align;
	abort();
}
const uint8_t __rust_alloc_error_handler_should_panic = 0;
const uint8_t __rust_no_alloc_shim_is_unstable = 0;
