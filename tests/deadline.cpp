// How long the gateway waits for a worker's reply to start.
#include "mc/gateway.hpp"
#include <stdexcept>
using namespace mc;
#define CHECK(x)                                                                                   \
    do {                                                                                           \
        if (!(x))                                                                                  \
            throw std::runtime_error(#x);                                                          \
    } while (false)

int main() {
    J chat = {{"id", "chat"}};
    J voice = {{"speech", {{"kind", "speech"}, {"fields", nullptr}, {"voices", J::array()}}}};
    J song = {{"speech", {{"kind", "music"}, {"fields", nullptr}, {"voices", nullptr}}}};
    // Chat keeps the configured deadline. Media get at least ten minutes.
    CHECK(gateway_deadline("/v1/chat/completions", chat, 5000) == 5000);
    CHECK(gateway_deadline("/v1/videos", chat, 5000) == 600000);
    // Images, made one after another, get an hour.
    CHECK(gateway_deadline("/v1/images/generations", chat, 5000) == 3600000);
    CHECK(gateway_deadline("/v1/images/edits", chat, 5000) == 3600000);
    CHECK(gateway_deadline("/v1/images/edits", chat, 7200000) == 7200000);
    CHECK(gateway_deadline("/v1/audio/speech", voice, 5000) == 600000);
    CHECK(gateway_deadline("/v1/audio/speech", chat, 5000) == 600000);
    // A music model answers only when the whole song is made: an hour.
    CHECK(gateway_deadline("/v1/audio/speech", song, 5000) == 3600000);
    CHECK(gateway_deadline("/v1/audio/speech", song, 7200000) == 7200000);
    CHECK(gateway_deadline("/v1/audio/transcriptions", song, 5000) == 600000);
    // A malformed record is read as speech.
    CHECK(gateway_deadline("/v1/audio/speech", J{{"speech", "music"}}, 5000) == 600000);
    return 0;
}
