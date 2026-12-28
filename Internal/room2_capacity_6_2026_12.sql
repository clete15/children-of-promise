/* Infants / Toddlers PI (Room 2): DCFS licensed capacity is 6, with 2 teachers (Dec 2026).

   dimClassrooms.DCFSCapacity is the ONE place the capacity lives. Every page reads it by
   RoomNumber (Attendance chart, Room Roster, Classrooms & Staffing, the CB4 ratios page,
   the projection), so this one UPDATE changes it everywhere. RequiredSlots is kept in
   step only for tidiness; nothing reads it.

   Run in the portal SQL box, then check the SELECT shows 6 for Room 2. */

UPDATE dimClassrooms
   SET DCFSCapacity = 6, RequiredSlots = '6'
 WHERE RoomNumber = 2 AND Room = N'Infants / Toddlers PI';

SELECT RoomNumber, Room, Type, AgeRange, DCFSCapacity
  FROM dimClassrooms
 ORDER BY RoomNumber;
