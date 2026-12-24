# Kiểm thử màn hình khách JPOS trên Windows

**Mục tiêu** — Kiểm tra cửa sổ phụ khi khởi động, độ chính xác của giỏ hàng và việc ẩn QR cũ khi mất kết nối. Các ô bên dưới dành cho người chạy thử trên máy thật.

## Chuẩn bị

1. Nhấn **Win + P → Extend**. Trong Settings → System → Display, đặt màn hình thu ngân làm màn hình chính. Ghi lại vị trí trái/phải, độ phân giải và tỷ lệ hiển thị của từng màn hình.
2. Đóng JPOS đang chạy. Trên máy đã thiết lập môi trường phát triển JPOS, chạy từ thư mục dự án với nhánh `main` sạch.

   ```powershell
   git switch main
   git pull --ff-only origin main
   git log -1 --oneline
   pnpm install --frozen-lockfile
   pnpm tauri:dev
   ```

3. Kiểm tra mã commit. Bản sửa chưa tăng số phiên bản. Dùng ứng dụng Tauri vừa chạy để thử cửa sổ phụ. Mở trang web trong trình duyệt sẽ dùng cơ chế đồng bộ khác.
4. Dùng tài khoản, hội viên và đơn thử nghiệm. Chuẩn bị hai sản phẩm khác giá. Không chuyển tiền thật hoặc xác nhận đã thu tiền. Hủy từng yêu cầu thanh toán thử trước khi tạo đơn tiếp theo.

## Kiểm tra nhanh trên hai màn hình

| Đạt | Mã | Thao tác | Kết quả mong đợi |
| --- | --- | --- | --- |
| [ ] | CD01 | Mở JPOS, đăng nhập và vào quầy bán hàng. Lặp lại 3 lần sau khi thoát hẳn ứng dụng. | Màn hình khách toàn màn hình trên màn hình phụ, cửa sổ thu ngân giữ focus. Không phải bấm vào cửa sổ khách để nhận dữ liệu. |
| [ ] | CD02 | Thêm sản phẩm A, B, thay đổi số lượng 10 lần liên tiếp, xóa A. Để yên 15 giây. | Sau thao tác cuối, tên, số lượng và tổng tiền khớp quầy. Không quay về giỏ cũ hoặc báo chờ kết nối khi giỏ đứng yên. |
| [ ] | CD03 | Tạo QR cho đơn A. Sau khi QR hiện, hủy ở quầy. Chờ 15 giây rồi tạo đơn B khác số tiền. | QR A biến mất sau khi quầy xác nhận hủy, không hiện lại. Màn hình về giỏ hoặc chờ nếu giỏ rỗng. Đơn B hiển thị đúng số tiền và nội dung mới. |
| [ ] | CD04 | Lặp CD03 với QR chuyển khoản cố định nếu cửa hàng có cấu hình. | QR cố định cũng biến mất khi hủy. Không báo thanh toán thành công. |
| [ ] | CD05 | Khi có giỏ hàng, đóng riêng cửa sổ khách bằng Alt + F4 sau khi chọn đúng cửa sổ. Vào Thành viên rồi quay lại Bán hàng. | Cửa sổ khách mở lại đúng màn hình. Giỏ hiện tại xuất hiện mà không cần sửa số lượng. Không có hai cửa sổ khách. |
| [ ] | CD06 | Tra cứu hội viên thử, chọn gói, bỏ chọn rồi quay lại quầy. Đăng xuất. | Dữ liệu lần lượt khớp từng màn hình. Sau đăng xuất không còn thông tin hội viên, giỏ hoặc QR. |
| [ ] | CD07 | Khi giỏ đang mở, rút màn hình phụ, cắm lại và chờ Windows nhận đủ hai màn hình. Ghi nhận có tự phục hồi không. Nếu chưa, vào Thành viên rồi quay lại Bán hàng để yêu cầu mở lại. | Sau khi yêu cầu mở lại, cửa sổ khách nằm trên màn hình phụ và cập nhật đúng giỏ. Ghi riêng nếu cửa sổ che quầy hoặc cần khởi động lại JPOS. |
| [ ] | CD08 | Thoát JPOS, ngắt màn hình phụ rồi mở lại. Sau đó nối lại, chọn Extend và vào lại quầy. | Khi chỉ có một màn hình, JPOS cảnh báo và không mở cửa sổ phụ che quầy. Khi mở lại quầy với hai màn hình, khách thấy đúng dữ liệu. |

## Kiểm tra mất liên lạc với thu ngân

Chạy trên bản Tauri dev. Mở DevTools **của cửa sổ thu ngân** bằng Ctrl + Shift + I, vào Sources. Dùng Pause script execution (F8) và xác nhận trình gỡ lỗi đã dừng JavaScript. Giữ cửa sổ khách hoạt động. Rút mạng chỉ làm gián đoạn kết nối Internet, không mô phỏng mất event nội bộ.

| Đạt | Mã | Thao tác | Kết quả mong đợi |
| --- | --- | --- | --- |
| [ ] | CD09 | Tạo QR thử còn hạn trên 30 giây. Tạm dừng thu ngân 12 giây. Lặp lại với QR cố định nếu có. | QR biến mất trong khoảng 5 giây từ lần gửi cuối. Màn hình khách báo “Đang chờ kết nối với quầy thu ngân”. QR không xuất hiện lại trong lúc quầy còn dừng. |
| [ ] | CD10 | Nhấn F8 để chạy tiếp, đợi quầy đồng bộ rồi hủy QR. | Kết nối tự phục hồi. QR còn hiệu lực có thể hiện lại trước khi hủy. Sau khi hủy, QR không quay lại. |
| [ ] | CD11 | Với giỏ thường, tạm dừng thu ngân 15 giây rồi chạy tiếp, đổi số lượng. | Sau khoảng 9 giây từ lần gửi cuối, giỏ biến mất và có thông báo chờ. Khi quầy chạy tiếp, giỏ mới tự hiện, không cần mở lại ứng dụng. |

Các ngưỡng tính từ lần cập nhật cuối của thu ngân. Thu ngân gửi lại mỗi 2 giây. Khi event không đến, màn hình khách kiểm tra Rust mỗi giây. Tạm dừng thu ngân kiểm tra mất heartbeat. Để kiểm tra riêng tình huống listener đăng ký thành công nhưng không nhận event, chạy các test mô phỏng bên dưới.

## Kiểm thử tự động

```powershell
node --test test/customerDisplay.test.mjs
cargo test --manifest-path src-tauri/Cargo.toml --locked --lib customer_display
```

Các test bao gồm mất event 15 giây, giỏ đổi liên tục, hủy QR không có event, phản hồi đến trễ, đọc bị treo, mở lại khi dữ liệu hết hạn và dừng heartbeat khi rời quầy.

## Ghi kết quả

- Ngày giờ (dd/mm/yyyy HH:mm) __________ · Người thử __________ · Commit __________
- Windows / WebView2 __________ · Màn hình chính __________ · Màn hình phụ __________
- Đạt ___ / 11 · Không đạt __________ · Chưa chạy hoặc không áp dụng __________
- Với mỗi lỗi, ghi mã CD, thao tác cuối, thời gian chờ, kết quả thực tế và số lần tái hiện. Che QR và dữ liệu cá nhân trong ảnh hoặc video.

**Dừng thử thanh toán nếu QR đã hủy xuất hiện lại, sai số tiền hoặc còn hiện khi quầy đã dừng quá ngưỡng.** Ghi lại kết quả trước khi khởi động lại.
