# Approve coach workouts

1. Ask the coach to use **Download workout file** in Crank and send you the `.crank.json` file.
2. Open it with **Import workout** in Crank to review the intervals.
3. Use **Add file → Upload files** in the [approved-workouts folder on GitHub](https://github.com/HansesLeo/crank-beta/tree/main/approved-workouts) to add the reviewed file to `main`.
4. Open **Actions → Publish Crank beta → Run workflow**. Approved workouts appear in the **Coach workouts** collection. [Publish Crank beta](https://github.com/HansesLeo/crank-beta/actions/workflows/deploy.yml)

To remove a workout from the collection, delete its file from this folder on GitHub and run the publishing workflow again.

The workflow accepts Crank files with % FTP targets and flags duplicate workout names. If a workout uses fixed watts, open it in the editor, enter the reference FTP, and download a new copy.
