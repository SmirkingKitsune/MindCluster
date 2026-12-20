// Standalone CUDA/NCCL transport test. Pipe rank 0's stdout to rank 1 through SSH.
// All diagnostics, including NCCL's own stdout, go to stderr. No model is loaded.
#include <cuda_runtime_api.h>
#include <nccl.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <unistd.h>
#include <vector>

static void check(cudaError_t error, const char *operation) {
    if (error != cudaSuccess) {
        std::fprintf(stderr, "%s: %s\n", operation, cudaGetErrorString(error));
        std::exit(1);
    }
}
static void check(ncclResult_t error, const char *operation) {
    if (error != ncclSuccess) {
        std::fprintf(stderr, "%s: %s\n", operation, ncclGetErrorString(error));
        std::exit(1);
    }
}
#define CHECK(operation) check((operation), #operation)

int main(int argc, char **argv) {
    if (argc != 2 ||
        (std::strcmp(argv[1], "local") && std::strcmp(argv[1], "0") && std::strcmp(argv[1], "1"))) {
        std::fprintf(stderr, "Usage: nccl_smoke local|0|1\n");
        return 2;
    }
    const int size = std::strcmp(argv[1], "local") == 0 ? 1 : 2;
    const int rank = std::strcmp(argv[1], "1") == 0 ? 1 : 0;
    const int channel = dup(STDOUT_FILENO);
    if (channel == -1 || dup2(STDERR_FILENO, STDOUT_FILENO) == -1)
        return 1;

    std::setvbuf(stdout, nullptr, _IONBF, 0);
    int version;
    cudaDeviceProp gpu{};
    CHECK(cudaSetDevice(0));
    CHECK(cudaGetDeviceProperties(&gpu, 0));
    CHECK(ncclGetVersion(&version));
    std::fprintf(stderr, "rank=%d world=%d gpu=%s NCCL=%d\n", rank, size, gpu.name, version);
    ncclUniqueId id{};
    if (!rank) {
        CHECK(ncclGetUniqueId(&id));
        if (size == 2 && write(channel, &id, sizeof(id)) != sizeof(id))
            return 1;
    } else if (std::fread(&id, 1, sizeof(id), stdin) != sizeof(id)) {
        std::fprintf(stderr, "Missing NCCL bootstrap ID from rank 0\n");
        return 1;
    }
    close(channel);
    ncclComm_t comm;
    CHECK(ncclCommInitRank(&comm, size, id, rank));
    cudaStream_t stream;
    CHECK(cudaStreamCreateWithFlags(&stream, cudaStreamNonBlocking));
    constexpr size_t max_bytes = 64u << 20;
    int32_t *src, *dst;
    CHECK(cudaMalloc(&src, max_bytes));
    CHECK(cudaMalloc(&dst, max_bytes));
    std::vector<int32_t> host(max_bytes / sizeof(int32_t));
    for (size_t bytes : {4096u, 1u << 20, 16u << 20, 64u << 20}) {
        size_t count = bytes / sizeof(int32_t);
        for (size_t i = 0; i < count; ++i)
            host[i] = int(i % 65521) + rank + 1;
        CHECK(cudaMemcpy(src, host.data(), bytes, cudaMemcpyHostToDevice));
        for (int op = 0; op < 3; ++op) {
            const char *name = op == 0 ? "all_reduce" : op == 1 ? "all_gather" : "reduce_scatter";
            auto collective = [&]() {
                if (op == 0)
                    CHECK(ncclAllReduce(src, dst, count, ncclInt32, ncclSum, comm, stream));
                if (op == 1)
                    CHECK(ncclAllGather(src, dst, count / size, ncclInt32, comm, stream));
                if (op == 2)
                    CHECK(ncclReduceScatter(src, dst, count / size, ncclInt32, ncclSum, comm,
                                            stream));
            };
            for (int i = 0; i < 3; ++i)
                collective();
            CHECK(cudaMemsetAsync(dst, 0, bytes, stream));
            CHECK(cudaStreamSynchronize(stream));
            const int iterations = bytes <= (1u << 20) ? 20 : 5;
            auto start = std::chrono::steady_clock::now();
            for (int i = 0; i < iterations; ++i)
                collective();
            CHECK(cudaStreamSynchronize(stream));
            double elapsed =
                std::chrono::duration<double>(std::chrono::steady_clock::now() - start).count() /
                iterations;
            const size_t output = op == 2 ? count / size : count;
            CHECK(cudaMemcpy(host.data(), dst, output * sizeof(int32_t), cudaMemcpyDeviceToHost));
            for (size_t i = 0; i < output; ++i) {
                const size_t offset = op == 2 ? rank * (count / size) : 0;
                const int expected = op == 1
                                         ? int(i % (count / size) % 65521 + i / (count / size) + 1)
                                         : int((i + offset) % 65521) * size + size * (size + 1) / 2;
                if (host[i] != expected) {
                    std::fprintf(stderr, "rank=%d %s mismatch at %zu: got %d expected %d\n", rank,
                                 name, i, host[i], expected);
                    return 1;
                }
            }
            std::fprintf(
                stderr,
                "rank=%d op=%s bytes=%zu iterations=%d us=%.2f alg_GBps=%.3f verified=%zu\n", rank,
                name, bytes, iterations, elapsed * 1e6, bytes / elapsed / 1e9, output);
        }
    }
    CHECK(ncclCommDestroy(comm));
    CHECK(cudaStreamDestroy(stream));
    CHECK(cudaFree(src));
    CHECK(cudaFree(dst));
    std::fprintf(stderr, "PASS rank=%d world=%d\n", rank, size);
}
