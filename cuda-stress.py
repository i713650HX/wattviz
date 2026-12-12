import ctypes, time, sys, json

# CUDA stress worker: loads a PTX kernel via CUDA Driver API and runs it
# continuously until stopped. Prints one JSON status line per second so the
# parent Electron process can track progress. All output is ASCII.
nvcuda = ctypes.CDLL('nvcuda.dll')

# CUDA error codes we care about
CUDA_OK = 0

PTX = br'''
.version 4.2
.target sm_30
.address_size 64
.visible .entry stress(.param .u64 out)
{
    .reg .u32 %r;
    .reg .f32 %f;
    .reg .u64 %rd;
    .reg .pred %p;
    ld.param.u64 %rd, [out];
    mov.u32 %r, 0;
    mov.f32 %f, 0f3F800000;
loop:
    setp.ge.u32 %p, %r, 0x4000000;
    @%p bra done;
    fma.rn.f32 %f, %f, %f, 0f3F800001;
    add.u32 %r, %r, 1;
    bra loop;
done:
    st.global.f32 [%rd], %f;
    ret;
}
'''

def main():
    duration = 0
    if len(sys.argv) > 1:
        try: duration = float(sys.argv[1])
        except: duration = 0

    rc = nvcuda.cuInit(0)
    if rc != CUDA_OK:
        print(json.dumps({'error': 'cuInit', 'code': rc}), flush=True); return 1
    dev = ctypes.c_int(0)
    rc = nvcuda.cuDeviceGet(ctypes.byref(dev), 0)
    if rc != CUDA_OK:
        print(json.dumps({'error': 'cuDeviceGet', 'code': rc}), flush=True); return 1
    ctx = ctypes.c_void_p()
    rc = nvcuda.cuCtxCreate_v2(ctypes.byref(ctx), 0, dev.value)
    if rc != CUDA_OK:
        print(json.dumps({'error': 'cuCtxCreate', 'code': rc}), flush=True); return 1

    mod = ctypes.c_void_p()
    rc = nvcuda.cuModuleLoadData(ctypes.byref(mod), PTX)
    if rc != CUDA_OK:
        print(json.dumps({'error': 'cuModuleLoadData', 'code': rc}), flush=True); return 1
    func = ctypes.c_void_p()
    rc = nvcuda.cuModuleGetFunction(ctypes.byref(func), mod, b'stress')
    if rc != CUDA_OK:
        print(json.dumps({'error': 'cuModuleGetFunction', 'code': rc}), flush=True); return 1
    out = ctypes.c_void_p()
    rc = nvcuda.cuMemAlloc_v2(ctypes.byref(out), 8)
    if rc != CUDA_OK:
        print(json.dumps({'error': 'cuMemAlloc', 'code': rc}), flush=True)
        return 1
    arg = ctypes.c_void_p(out.value)
    args = (ctypes.c_void_p * 1)(ctypes.cast(ctypes.byref(arg), ctypes.c_void_p))

    blocks, threads = 512, 256
    t0 = time.time()
    iteration = 0
    print(json.dumps({'ready': True, 'grid': blocks, 'block': threads}), flush=True)
    while True:
        elapsed = time.time() - t0
        if duration > 0 and elapsed >= duration:
            break
        rc = nvcuda.cuLaunchKernel(func, blocks, 1, 1, threads, 1, 1, 0, None, args, None)
        if rc != CUDA_OK:
            print(json.dumps({'error': 'cuLaunchKernel', 'code': rc}), flush=True); return 1
        rc = nvcuda.cuCtxSynchronize()
        if rc != CUDA_OK:
            print(json.dumps({'error': 'cuCtxSynchronize', 'code': rc}), flush=True); return 1
        iteration += 1
        if iteration % 2 == 0:
            print(json.dumps({'tick': round(time.time()-t0, 1), 'iter': iteration}), flush=True)
    print(json.dumps({'done': True, 'seconds': round(time.time()-t0, 1), 'iter': iteration}), flush=True)
    return 0

if __name__ == '__main__':
    sys.exit(main())
