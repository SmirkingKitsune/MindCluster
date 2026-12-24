#pragma once
#include "state.hpp"
#include <condition_variable>

namespace mc {
class Cluster;
// Image limits for one message, in decoded bytes. A whole request must also fit in the
// 64 MB a listener accepts, and base64 adds a third.
constexpr size_t image_bytes = 20 * 1024 * 1024;
constexpr size_t message_image_bytes = 40 * 1024 * 1024;
constexpr size_t message_images = 8;

// The MIME type of a PNG, JPEG, WebP or GIF image, read from its first bytes, else "".
string image_type(std::string_view bytes);
// The bytes of an inline base64 image. Throws unless they are one of those four types.
string decode_image(const string &url);
string encode_image(std::string_view bytes);
// Whether any message in these items carries an image.
bool has_images(const J &items);

// The images of saved chats. A message keeps only an image's `file_id`, "file_" and the
// SHA-256 of its bytes. The bytes are a file on every peer, at
// attachments/<SHA-256 of the tenant>/<SHA-256 of the bytes>, so they stay out of the event
// log and the heartbeat, which has three seconds to finish. Peers copy a missing file in
// the background, or at once when a reply needs it.
class Attachments {
    const Config &c;
    Cluster &cluster;
    State &db;
    const fs::path root;
    std::mutex mu;
    std::condition_variable_any wake;
    // Files a request in progress has written but not yet stored a message for.
    std::map<string, int> held;
    struct Retry {
        int tries = 0;
        int64_t at = 0;
    };
    // Files that couldn't be copied yet, by path. Only the background thread uses it.
    std::map<string, Retry> missing;
    std::jthread copier;
    fs::path place(const string &folder, const string &file) const;
    bool fetch(const string &folder, const string &file);
    void copy_missing(std::stop_token);
    void sweep();
    void run(std::stop_token);

  public:
    // Keeps files from being swept until the message that uses them is stored.
    class Hold {
        Attachments *owner = nullptr;
        std::vector<string> paths;
        friend class Attachments;

      public:
        Hold() = default;
        Hold(Hold &&other) noexcept : owner(other.owner), paths(std::move(other.paths)) {
            other.owner = nullptr;
        }
        Hold(const Hold &) = delete;
        ~Hold();
    };
    Attachments(const Config &, Cluster &, State &);
    void start();
    void stop();
    // Writes the inline images in these items to files and puts their IDs in their place.
    [[nodiscard]] Hold keep(const string &tenant, J &items);
    // Puts stored images back inline, newest first while they fit in one request. The
    // others become a short note, as does every image if the model can't read them.
    void expand(const string &tenant, J &items, bool readable);
    // The bytes behind a file ID, copied from a peer if this one doesn't have them yet.
    std::optional<string> read(const string &tenant, const string &id);
    // Answers a peer that asks for a file.
    WireReply serve(const J &request);
};
} // namespace mc
